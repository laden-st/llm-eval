import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { ConfigError, normalizePath } from "../contracts.ts";
import { APPLICATION_ID, MIGRATIONS } from "./migrations.ts";

const FOLDER = ".llm-eval";
const BUSY_TIMEOUT_MS = 5000;
const SQLITE_BUSY = 5;

export function defaultDatabasePath(root: string): string {
  return join(root, FOLDER, "llm-eval.db");
}

/** Opens the file, creates it if it is missing, and brings its schema up to date. */
export function openDatabase(file: string): DatabaseSync {
  const path = resolve(file);
  let db: DatabaseSync | undefined;
  try {
    createFolder(dirname(path));
    if (existsSync(path)) refuseOthers(path);
    db = new DatabaseSync(path);
    // First, because everything after it can meet the lock of another process.
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    switchToWal(db);
    db.exec("PRAGMA foreign_keys = ON");
    migrate(db);
    return db;
  } catch (error) {
    db?.close();
    throw new ConfigError(`Cannot open ${normalizePath(path)}: ${(error as Error).message}`, { cause: error });
  }
}

/** Runs `work` in one transaction. It must not be async: the transaction ends when it returns. */
export function withTransaction<T>(db: DatabaseSync, work: () => T): T {
  // IMMEDIATE takes the write lock at once. A transaction that starts by reading can fail later without waiting.
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    // SQLite ends the transaction by itself after some errors, for example when the disk is full.
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

/** All reads of `read` see the same state, whatever another process writes meanwhile. It must not be async either. */
export function withSnapshot<T>(db: DatabaseSync, read: () => T): T {
  db.exec("BEGIN");
  try {
    return read();
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
  }
}

function createFolder(folder: string): void {
  mkdirSync(folder, { recursive: true });
  // Only in our own folder: with --db the file can be in a folder of the user, and `*` would hide everything there from git.
  if (basename(folder) !== FOLDER) return;
  try {
    writeFileSync(join(folder, ".gitignore"), "*\n", { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

/**
 * While another process is about to write, SQLite refuses to change the mode at once with SQLITE_BUSY, whatever `busy_timeout`
 * says. Two processes that create the same file meet in this way.
 */
function switchToWal(db: DatabaseSync): void {
  const deadline = performance.now() + BUSY_TIMEOUT_MS;
  while (true) {
    try {
      db.exec("PRAGMA journal_mode = WAL");
      return;
    } catch (error) {
      // node:sqlite gives the extended code, such as 517 for SQLITE_BUSY_SNAPSHOT. Its low byte is the kind of the error.
      const kind = ((error as { errcode?: number }).errcode ?? 0) & 0xff;
      if (kind !== SQLITE_BUSY || performance.now() > deadline) throw error;
      // The API of node:sqlite is synchronous, and so is this pause of 20 ms.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

/**
 * `--db` can name a database of another program by mistake, or one of a newer version. It must stay as it is, so it is looked at
 * through a connection that cannot write: even a mere closing can change a file.
 */
function refuseOthers(path: string): void {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    // One transaction, so that all three are from the same moment: another process can be creating this file right now.
    db.exec("BEGIN");
    const tables = numberOf(db, "SELECT count(*) AS value FROM sqlite_schema");
    const id = numberOf(db, "SELECT application_id AS value FROM pragma_application_id");
    const version = schemaVersion(db);
    // A new, empty file has none of the three.
    if (id !== APPLICATION_ID && (id !== 0 || version !== 0 || tables > 0)) {
      throw new Error("this is a database of another program");
    }
    refuseNewer(version);
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
    db.close();
  }
}

function refuseNewer(version: number): void {
  if (version > MIGRATIONS.length) throw new Error("it was made by a newer version of llm-eval");
}

function migrate(db: DatabaseSync): void {
  if (schemaVersion(db) === MIGRATIONS.length) return;
  withTransaction(db, () => {
    // Read again: another process can have done it while this one waited for the lock.
    const version = schemaVersion(db);
    refuseNewer(version);
    for (const sql of MIGRATIONS.slice(version)) db.exec(sql);
    db.exec(`PRAGMA application_id = ${APPLICATION_ID}`);
    db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
  });
}

function schemaVersion(db: DatabaseSync): number {
  return numberOf(db, "SELECT user_version AS value FROM pragma_user_version");
}

function numberOf(db: DatabaseSync, sql: string): number {
  return (db.prepare(sql).get() as { value: number }).value;
}
