import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { promisify } from "node:util";

import { APPLICATION_ID, MIGRATIONS } from "../src/db/migrations.ts";
import { withTransaction } from "../src/db/open.ts";
import {
  createRedactor,
  createRun,
  defaultDatabasePath,
  finishRun,
  lastCompletedRun,
  listRuns,
  loadPricing,
  openDatabase,
  readAttempts,
  readRun,
  saveAttempt,
} from "../src/index.ts";
import type { NewAttempt, NewRun } from "../src/index.ts";
import { cleanUp, openForTest, tempFolder } from "./helpers.ts";

const OPEN_MODULE = new URL("../src/db/open.ts", import.meta.url).href;
const at = new Date("2026-12-28T02:00:00Z");

function pragma(db: DatabaseSync, name: string): unknown {
  return Object.values(db.prepare(`PRAGMA ${name}`).get() ?? {})[0];
}

test("a new file gets its folder, its pragmas and strict tables", (t) => {
  const root = tempFolder(t);
  const file = defaultDatabasePath(root);
  assert.equal(file, join(root, ".llm-eval", "llm-eval.db"));
  const db = openForTest(t, file);
  assert.equal(pragma(db, "journal_mode"), "wal");
  assert.equal(pragma(db, "foreign_keys"), 1);
  assert.equal(pragma(db, "busy_timeout"), 5000);
  assert.equal(pragma(db, "user_version"), 1);
  const tables = db.prepare("SELECT name, strict FROM pragma_table_list WHERE name NOT LIKE 'sqlite_%'").all();
  assert.equal(tables.length, 7);
  assert.ok(tables.every((table) => table["strict"] === 1));
  assert.equal(readFileSync(join(root, ".llm-eval", ".gitignore"), "utf8"), "*\n");
});

test("a .gitignore is written only into .llm-eval, and an existing one is kept", (t) => {
  const root = tempFolder(t);
  openForTest(t, join(root, "data", "other.db"));
  assert.ok(!existsSync(join(root, "data", ".gitignore")));
  openForTest(t, defaultDatabasePath(root));
  const ignore = join(root, ".llm-eval", ".gitignore");
  writeFileSync(ignore, "mine\n");
  openForTest(t, defaultDatabasePath(root));
  assert.equal(readFileSync(ignore, "utf8"), "mine\n");
});

test("a second opening keeps the data", (t) => {
  const file = join(tempFolder(t), "a.db");
  const first = openForTest(t, file);
  createRun({ db: first, redact: String }, newRun());
  first.close();
  assert.equal(openForTest(t, file).prepare("SELECT count(*) AS n FROM runs").get()?.["n"], 1);
});

const refused = (file: string, message: RegExp) => {
  const before = readFileSync(file);
  assert.throws(() => openDatabase(file), { name: "ConfigError", message });
  assert.deepEqual(readFileSync(file), before);
};

test("a database of another program, a newer one and a file that is no database are refused and not changed", (t) => {
  const folder = tempFolder(t);
  const make = (name: string, sql: string) => {
    const db = new DatabaseSync(join(folder, name));
    db.exec(sql);
    db.close();
    return join(folder, name);
  };
  refused(
    make("foreign.db", "CREATE TABLE notes (text TEXT); PRAGMA user_version = 1"),
    /foreign\.db: this is a database of/,
  );
  refused(make("empty-with-version.db", "PRAGMA user_version = 1"), /another program/);
  refused(make("empty-with-id.db", "PRAGMA application_id = 7"), /another program/);
  // Not in WAL mode, and it stays so.
  const id = `PRAGMA application_id = ${APPLICATION_ID}`;
  refused(
    make("newer.db", `CREATE TABLE runs (id INTEGER); ${id}; PRAGMA user_version = 99`),
    /made by a newer version/,
  );
  const text = join(folder, "text.db");
  writeFileSync(text, "this is not a database, only a text that is long enough to have a header");
  refused(text, /not a database/);
});

/** Runs a script that ends without closing its database, as a crash does. */
async function crash(file: string, script: string): Promise<void> {
  const args = ["--input-type=module", "-e", `${script}; process.kill(process.pid, "SIGKILL");`, file];
  await once(spawn(process.execPath, args, { stdio: "ignore" }), "exit");
}

test("what a crash left in the -wal is read again, and the one of another program is not touched", async (t) => {
  const folder = tempFolder(t);
  const ours = join(folder, "ours.db");
  const foreign = join(folder, "foreign.db");
  await Promise.all([
    crash(
      ours,
      `import { openDatabase } from ${JSON.stringify(OPEN_MODULE)};
       openDatabase(process.argv[1]).exec("INSERT INTO response_cache VALUES ('k', '{}', NULL, 'now')")`,
    ),
    crash(
      foreign,
      `import { DatabaseSync } from "node:sqlite";
       new DatabaseSync(process.argv[1]).exec("PRAGMA journal_mode = WAL; CREATE TABLE notes (text TEXT)")`,
    ),
  ]);
  assert.ok(existsSync(`${ours}-wal`) && existsSync(`${foreign}-wal`), "both crashes left a -wal");
  assert.equal(openForTest(t, ours).prepare("SELECT key FROM response_cache").get()?.["key"], "k");

  const read = () => [foreign, `${foreign}-wal`].map((file) => readFileSync(file));
  const before = read();
  assert.throws(() => openDatabase(foreign), /another program/);
  assert.deepEqual(read(), before);
});

// EXCLUSIVE stops the first read, which busy_timeout covers. IMMEDIATE lets us read, and then SQLite refuses the change to WAL
// at once and without waiting.
for (const mode of ["EXCLUSIVE", "IMMEDIATE"]) {
  test(`opening waits for another process that holds the ${mode} lock of a file that is not in WAL mode`, async (t) => {
    const file = join(tempFolder(t), "locked.db");
    const script = `
      import { DatabaseSync } from "node:sqlite";
      const db = new DatabaseSync(process.argv[1]);
      // While we ask again and again, its COMMIT can meet our short read locks.
      db.exec("PRAGMA busy_timeout = 5000; BEGIN ${mode}");
      console.log("locked");
      setTimeout(() => { db.exec("COMMIT"); db.close(); }, 300);
    `;
    const args = ["--input-type=module", "-e", script, file];
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "inherit"] });
    const exited = once(child, "exit");
    await once(child.stdout, "data");
    const db = openForTest(t, file);
    assert.equal(pragma(db, "journal_mode"), "wal");
    assert.equal(pragma(db, "user_version"), 1);
    assert.deepEqual(await exited, [0, null], "the other process could finish its transaction");
  });
}

test("the schema is not created twice if another process creates it during the wait", async (t) => {
  const file = join(tempFolder(t), "migrating.db");
  const script = `
    import { DatabaseSync } from "node:sqlite";
    import { APPLICATION_ID, MIGRATIONS } from ${JSON.stringify(new URL("../src/db/migrations.ts", import.meta.url).href)};
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA journal_mode = WAL; BEGIN IMMEDIATE");
    for (const sql of MIGRATIONS) db.exec(sql);
    db.exec("PRAGMA application_id = " + APPLICATION_ID + "; PRAGMA user_version = " + MIGRATIONS.length);
    console.log("locked");
    setTimeout(() => { db.exec("COMMIT"); db.close(); }, 300);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, file], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(child, "exit");
  await once(child.stdout, "data");
  assert.equal(pragma(openForTest(t, file), "user_version"), 1);
  assert.deepEqual(await exited, [0, null]);
});

test("a file that another process sets up during the check is not taken for one of another program", (t) => {
  const file = join(tempFolder(t), "race.db");
  // The other process has switched the new file to WAL and is about to create the tables.
  const other = new DatabaseSync(file);
  cleanUp(t, () => other.close());
  other.exec("PRAGMA journal_mode = WAL");
  const { prepare } = DatabaseSync.prototype;
  const asked: string[] = [];
  t.mock.method(DatabaseSync.prototype, "prepare", function ask(this: DatabaseSync, sql: string) {
    asked.push(sql);
    // Exactly between the two reads that gave `id = 0, version = 1` before.
    if (asked.length === 3) {
      withTransaction(other, () => {
        for (const migration of MIGRATIONS) other.exec(migration);
        other.exec(`PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = ${MIGRATIONS.length}`);
      });
    }
    return prepare.call(this, sql);
  });
  const db = openForTest(t, file);
  t.mock.restoreAll();
  assert.match(asked[1] ?? "", /application_id/);
  assert.match(asked[2] ?? "", /user_version/);
  assert.deepEqual([pragma(db, "application_id"), pragma(db, "user_version")], [APPLICATION_ID, MIGRATIONS.length]);
});

test("several processes can create the same files at the same time", async (t) => {
  const folder = tempFolder(t);
  // A common clock, so that they really meet: one file every 25 ms.
  const script = `
    import { openDatabase } from ${JSON.stringify(OPEN_MODULE)};
    const start = Number(process.argv[2]);
    for (let i = 0; i < 20; i += 1) {
      while (Date.now() < start + i * 25);
      openDatabase(process.argv[1] + "/" + i + ".db").close();
    }
  `;
  const start = String(Date.now() + 1000);
  const run = () => promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, folder, start]);
  await Promise.all([run(), run(), run(), run()]);
  assert.equal(pragma(openForTest(t, join(folder, "19.db")), "user_version"), 1);
});

test("a transaction that throws leaves nothing behind and does not block the next one", (t) => {
  const db = openForTest(t);
  db.exec("CREATE TABLE numbers (n INTEGER) STRICT");
  const add = () => db.exec("INSERT INTO numbers VALUES (1)");
  const failing = () =>
    withTransaction(db, () => {
      add();
      throw new Error("no");
    });
  assert.throws(failing, /^Error: no$/);
  assert.equal(
    withTransaction(db, () => (add(), "done")),
    "done",
  );
  assert.equal(db.prepare("SELECT count(*) AS n FROM numbers").get()?.["n"], 1);
});

function newRun(changes: Partial<NewRun> = {}): NewRun {
  return {
    suiteName: "s",
    suiteHash: "h1",
    target: { id: "t", type: "cli", program: "node", cwd: ".", args: [], passEnv: [], timeoutMs: 1, maxOutputBytes: 1 },
    graders: [{ type: "exact" }],
    gradersHash: "h2",
    cases: [{ id: "c1", tags: ["x"], input: { q: "a" }, expected: { text: "a" } }],
    pricing: loadPricing(),
    k: 2,
    label: null,
    maxCostNusd: null,
    baselineRunId: null,
    startedAt: at,
    ...changes,
  };
}

function newAttempt(runId: number, changes: Partial<NewAttempt> = {}): NewAttempt {
  return {
    runId,
    caseId: "c1",
    attemptIndex: 0,
    status: "ok",
    error: null,
    passed: true,
    request: { args: [] },
    output: { text: "a", latencyMs: 1.5 },
    outputFiles: null,
    responseCacheHit: false,
    costNusd: 20,
    spentNusd: 10,
    isPeak: false,
    startedAt: at,
    grades: [{ graderIndex: 0, type: "exact", passed: true, score: null, details: {} }],
    judgeCalls: [],
    ...changes,
  };
}

const judgeCall: NewAttempt["judgeCalls"][number] = {
  graderIndex: 1,
  callOrder: "AB",
  status: "ok",
  error: null,
  request: {},
  responseText: "{}",
  verdict: "A",
  responseCacheHit: false,
  usage: { promptTokens: 3, promptCacheHitTokens: 1, completionTokens: 2, reasoningTokens: 1 },
  costNusd: 8,
  spentNusd: 4,
  isPeak: false,
  responseModel: null,
  systemFingerprint: null,
};

test("a run, its attempts, grades and judge calls are stored as they are", (t) => {
  const store = { db: openForTest(t), redact: String };
  const runId = createRun(store, newRun({ maxCostNusd: 1000, label: "first" }));
  const usage = { promptTokens: 7, promptCacheHitTokens: 5, completionTokens: 3, reasoningTokens: 2 };
  saveAttempt(store, newAttempt(runId, { output: { text: "a", latencyMs: 1.5, usage }, judgeCalls: [judgeCall] }));
  const error = { code: "timeout", message: "after 1 ms" } as const;
  saveAttempt(
    store,
    newAttempt(runId, { attemptIndex: 1, status: "error", error, passed: false, output: null, grades: [] }),
  );

  const row = (sql: string) => ({ ...store.db.prepare(sql).get() });
  const run = row("SELECT k, case_count, max_cost_nusd, label, status, started_at, finished_at FROM runs");
  assert.deepEqual(run, {
    k: 2,
    case_count: 1,
    max_cost_nusd: 1000,
    label: "first",
    status: "running",
    started_at: "2026-12-28T02:00:00.000Z",
    finished_at: null,
  });
  assert.deepEqual(
    row(
      "SELECT passed, latency_ms, prompt_tokens, prompt_cache_hit_tokens, completion_tokens, reasoning_tokens FROM attempts",
    ),
    {
      passed: 1,
      latency_ms: 1.5,
      prompt_tokens: 7,
      prompt_cache_hit_tokens: 5,
      completion_tokens: 3,
      reasoning_tokens: 2,
    },
  );
  assert.deepEqual(
    row("SELECT passed, error_code, error_message, output_text, prompt_tokens FROM attempts WHERE attempt_index = 1"),
    {
      passed: 0,
      error_code: "timeout",
      error_message: "after 1 ms",
      output_text: null,
      prompt_tokens: null,
    },
  );
  assert.deepEqual(row("SELECT type, passed, score, details_json FROM grades"), {
    type: "exact",
    passed: 1,
    score: null,
    details_json: "{}",
  });
  assert.deepEqual(row("SELECT call_order, verdict, prompt_tokens, reasoning_tokens, spent_nusd FROM judge_calls"), {
    call_order: "AB",
    verdict: "A",
    prompt_tokens: 3,
    reasoning_tokens: 1,
    spent_nusd: 4,
  });
});

test("a run is read as it was at one moment, also if it is finished by another process during the reads", (t) => {
  // The other process stores the last attempt and finishes the run just before the read with this number.
  const readWhile = (before: number) => {
    const file = join(tempFolder(t), "read.db");
    const db = openForTest(t, file);
    const other = { db: openForTest(t, file), redact: String };
    const runId = createRun(other, newRun({ k: 1 }));
    const { prepare } = DatabaseSync.prototype;
    let count = 0;
    const mocked = t.mock.method(DatabaseSync.prototype, "prepare", function ask(this: DatabaseSync, sql: string) {
      if (this === db) count += 1;
      if (this === db && count === before) {
        saveAttempt(other, newAttempt(runId, { judgeCalls: [judgeCall] }));
        finishRun(other, runId, null, at);
      }
      return prepare.call(this, sql);
    });
    const run = readRun(db, runId);
    mocked.mock.restore();
    assert.equal(count, 5, "all reads were seen");
    assert.equal(db.isTransaction, false);
    const attempts = run?.cases[0]?.attempts ?? [];
    return [run?.status, run?.finishedAt, attempts.length, attempts[0]?.grades.length, attempts[0]?.judgeCalls.length];
  };
  const running = ["running", null, 0, undefined, undefined];
  // SQLite takes the snapshot with the first read, so before it the new state is right.
  assert.deepEqual(readWhile(1), ["completed", at.toISOString(), 1, 1, 1]);
  for (const before of [2, 3, 4, 5]) assert.deepEqual(readWhile(before), running, `before read ${before}`);
});

test("reading ends its transaction also if it fails, and works on a connection that cannot write", (t) => {
  const file = join(tempFolder(t), "read.db");
  const store = { db: openForTest(t, file), redact: String };
  const runId = createRun(store, newRun());
  using reader = new DatabaseSync(file, { readOnly: true });
  assert.equal(readRun(reader, runId)?.id, runId);
  assert.equal(readRun(reader, 99), null);
  assert.equal(reader.isTransaction, false);
  store.db.exec("UPDATE runs SET graders_json = 'broken'");
  assert.throws(() => readRun(reader, runId), SyntaxError);
  assert.equal(reader.isTransaction, false);
});

test("the list has all runs, the newest first, with the same values as each run", (t) => {
  const store = { db: openForTest(t), redact: String };
  assert.deepEqual(listRuns(store.db), []);
  const first = createRun(store, newRun({ label: "first" }));
  finishRun(store, first, "budget", at);
  const second = createRun(store, newRun({ baselineRunId: first }));
  const listed = listRuns(store.db);
  assert.deepEqual(
    listed.map(({ id, label, status, stopReason, finishedAt, baselineRunId }) => [
      id,
      label,
      status,
      stopReason,
      finishedAt,
      baselineRunId,
    ]),
    [
      [second, null, "running", null, null, first],
      [first, "first", "incomplete", "budget", at.toISOString(), null],
    ],
  );
  for (const info of listed)
    assert.deepEqual(readRun(store.db, info.id), { ...info, cases: readCases(store.db, info.id) });
});

const readCases = (db: DatabaseSync, id: number) => readRun(db, id)?.cases;

test("the attempts of one case have everything that was stored, and nothing of other cases and runs", (t) => {
  const store = { db: openForTest(t), redact: String };
  const cases = ["c1", "c2"].map((id) => ({ id, tags: [], input: { q: id }, expected: { text: "a" } }));
  const runId = createRun(store, newRun({ cases }));
  const other = createRun(store, newRun({ cases }));
  const failed = { ...judgeCall, status: "error", error: { code: "timeout", message: "late" }, verdict: null } as const;
  const output = { text: "a", latencyMs: 2, finishReason: "stop", responseModel: "m", systemFingerprint: "f" };
  const judgeCalls = [judgeCall, { ...failed, callOrder: "BA", responseText: null } as const];
  // Not in their order.
  saveAttempt(
    store,
    newAttempt(runId, { attemptIndex: 1, request: { n: 1 }, output, outputFiles: ["x.ts"], judgeCalls }),
  );
  saveAttempt(store, newAttempt(runId, { attemptIndex: 0, request: { n: 0 } }));
  saveAttempt(store, newAttempt(runId, { caseId: "c2" }));
  saveAttempt(store, newAttempt(other));

  const attempts = readAttempts(store.db, runId, "c1");
  assert.deepEqual(
    attempts.map(({ attemptIndex, request, outputFiles, grades }) => [
      attemptIndex,
      request,
      outputFiles,
      grades.length,
    ]),
    [
      [0, { n: 0 }, null, 1],
      [1, { n: 1 }, ["x.ts"], 1],
    ],
  );
  const [first, second] = attempts;
  assert.deepEqual([first?.finishReason, first?.responseModel, first?.systemFingerprint], [null, null, null]);
  assert.deepEqual([second?.finishReason, second?.responseModel, second?.systemFingerprint], ["stop", "m", "f"]);
  assert.equal(second?.startedAt, at.toISOString());
  assert.deepEqual(second?.judgeCalls, judgeCalls);
  assert.deepEqual(readAttempts(store.db, runId, "c3"), []);
});

test("a whole run and one of its cases give the same values, although they read other columns", (t) => {
  const store = { db: openForTest(t), redact: String };
  const runId = createRun(store, newRun());
  // Every column has a value, and no two numbers are equal.
  const usage = { promptTokens: 71, promptCacheHitTokens: 52, completionTokens: 33, reasoningTokens: 24 };
  const error = { code: "timeout", message: "after 1 ms" } as const;
  const output = { text: "a", latencyMs: 1.5, usage };
  const judgeCalls = [{ ...judgeCall, responseCacheHit: true }];
  const fields = { status: "error", error, output, isPeak: true, responseCacheHit: true, judgeCalls } as const;
  saveAttempt(store, newAttempt(runId, { ...fields, judgeCalls }));
  const [whole] = readRun(store.db, runId)?.cases[0]?.attempts ?? [];
  const [detailed] = readAttempts(store.db, runId, "c1");
  assert.ok(whole && detailed);
  assert.deepEqual([whole.usage, whole.latencyMs, whole.error, whole.outputText], [usage, 1.5, error, "a"]);
  const [wholeCall] = whole.judgeCalls;
  const [detailedCall] = detailed.judgeCalls;
  assert.ok(wholeCall && detailedCall);
  assert.deepEqual({ ...detailedCall, ...wholeCall }, detailedCall);
  assert.deepEqual({ ...detailed, ...whole, judgeCalls: detailed.judgeCalls }, detailed);
  assert.ok(!("request" in whole) && !("request" in wholeCall));
});

test("an attempt is stored completely or not at all", (t) => {
  const store = { db: openForTest(t), redact: String };
  const runId = createRun(store, newRun());
  // The same grader twice breaks the primary key after the attempt was inserted.
  const [grade] = newAttempt(runId).grades;
  assert.ok(grade);
  assert.throws(() => saveAttempt(store, newAttempt(runId, { grades: [grade, grade] })), /UNIQUE/);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM attempts").get()?.["n"], 0);
  assert.throws(() => saveAttempt(store, newAttempt(runId, { caseId: "unknown" })), /FOREIGN KEY/);
});

test("a secret does not take the rest of a stored JSON with it", (t) => {
  const store = { db: openForTest(t), redact: createRedactor({}, []) };
  // A key that was cut off has no end, so in a finished JSON text everything after it would look like a part of it.
  const request = { first: "-----BEGIN PRIVATE KEY-----\nMIIE", second: "kept" };
  saveAttempt(store, newAttempt(createRun(store, newRun()), { request }));
  const row = store.db.prepare("SELECT request_json FROM attempts").get();
  assert.deepEqual(JSON.parse(String(row?.["request_json"])), { first: "[REDACTED]", second: "kept" });
});

test("runs with the same prices share one snapshot", (t) => {
  const store = { db: openForTest(t), redact: String };
  createRun(store, newRun());
  createRun(store, newRun());
  createRun(store, newRun({ pricing: { ...loadPricing(), peakWindowsUtc: [] } }));
  const rows = store.db.prepare("SELECT pricing_snapshot_id AS id FROM runs ORDER BY id").all();
  assert.equal(new Set(rows.map((row) => row["id"])).size, 2);
  const [first] = store.db.prepare("SELECT json FROM pricing_snapshots ORDER BY id").all();
  assert.deepEqual(JSON.parse(String(first?.["json"])), loadPricing());
});

test("the last completed run counts all spending and says what has no price", (t) => {
  const store = { db: openForTest(t), redact: String };
  assert.equal(lastCompletedRun(store, "s", "t"), null);
  const first = createRun(store, newRun());
  saveAttempt(
    store,
    newAttempt(first, { judgeCalls: [judgeCall, { ...judgeCall, callOrder: "BA", spentNusd: null }] }),
  );
  saveAttempt(store, newAttempt(first, { attemptIndex: 1, spentNusd: null }));
  finishRun(store, first, null, at);
  // Neither an incomplete run nor one of another target counts.
  finishRun(store, createRun(store, newRun()), "budget", at);
  const other = createRun(store, newRun({ target: { ...newRun().target, id: "other" } }));
  finishRun(store, other, null, at);

  finishRun(store, createRun(store, newRun({ suiteName: "another suite" })), null, at);

  assert.deepEqual(lastCompletedRun(store, "s", "t"), { id: first, spentNusd: 14, unpricedCalls: 2 });
  const second = createRun(store, newRun());
  finishRun(store, second, null, at);
  assert.deepEqual(lastCompletedRun(store, "s", "t"), { id: second, spentNusd: 0, unpricedCalls: 0 }, "the newest one");
  assert.throws(() => finishRun(store, first, "crashed", at), /no running run/);
});

test("a variable with the value of a status does not change the status of an attempt", (t) => {
  const redact = createRedactor({ TOKEN_STATE: "ungraded" }, []);
  const store = { db: openForTest(t), redact };
  const runId = createRun(store, newRun({ label: "ungraded" }));
  saveAttempt(store, newAttempt(runId, { status: "ungraded", passed: null }));
  assert.equal(store.db.prepare("SELECT status FROM attempts").get()?.["status"], "ungraded");
  assert.equal(store.db.prepare("SELECT label FROM runs").get()?.["label"], "[REDACTED]");
});

test("the last completed run is found by names that were redacted when they were stored", (t) => {
  const store = { db: openForTest(t), redact: createRedactor({ MY_TOKEN: "suite-name-1" }, []) };
  const runId = createRun(store, newRun({ suiteName: "suite-name-1" }));
  finishRun(store, runId, null, at);
  assert.equal(lastCompletedRun(store, "suite-name-1", "t")?.id, runId);
});
