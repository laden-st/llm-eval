import type { DatabaseSync } from "node:sqlite";

import { redactDeep } from "../redact.ts";
import type { Redact } from "../redact.ts";

/** What the functions that write need. `redact` is a part of it, so none of them can be called without. */
export interface Store {
  db: DatabaseSync;
  redact: Redact;
}

/**
 * Columns that only hold words, hashes and times made by our own code. They are not redacted: a variable such as
 * `TOKEN_STATE=ungraded` would otherwise change the status of an attempt.
 */
const OWN_COLUMNS = new Set([
  "sha256",
  "suite_hash",
  "graders_hash",
  "case_hash",
  "key",
  "type",
  "status",
  "stop_reason",
  "error_code",
  "call_order",
  "created_at",
  "started_at",
  "finished_at",
]);

/**
 * The only way to insert a row. Every text passes `redact()` here once more, and a column `*_json` takes a value and not a
 * finished JSON text, because a secret with a quote looks different inside JSON. Returns the id of the row.
 */
export function insert(
  store: Store,
  sql: "INSERT" | "INSERT OR REPLACE",
  table: string,
  row: Record<string, unknown>,
): number {
  const columns = Object.keys(row);
  const places = columns.map(() => "?").join(", ");
  const statement = store.db.prepare(`${sql} INTO ${table} (${columns.join(", ")}) VALUES (${places})`);
  const { lastInsertRowid } = statement.run(...columns.map((column) => toSql(store.redact, column, row[column])));
  return Number(lastInsertRowid);
}

function toSql(redact: Redact, column: string, value: unknown): string | number | null {
  if (value === null || value === undefined) return null;
  if (column.endsWith("_json")) return JSON.stringify(redactDeep(redact, value));
  if (typeof value === "string") return OWN_COLUMNS.has(column) ? value : redact(value);
  if (typeof value === "number") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof Date) return value.toISOString();
  throw new TypeError(`Cannot store ${typeof value} in the column ${column}`);
}
