import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { TestContext } from "node:test";

import {
  createRedactor,
  createRun,
  finishRun,
  graderSchema,
  loadPricing,
  saveAttempt,
  targetSchema,
  writeCachedResponse,
} from "../src/index.ts";
import type { Redact, Store } from "../src/index.ts";
import { apiTarget, openForTest, tempFolder } from "./helpers.ts";

/** Known only by its pattern, as if a model or a dataset had it. */
const PATTERN = "sk-test-secret-123456";
/** Known only by the name in `apiKeyEnv`: no pattern, and a quote and a backslash, which look different in JSON. */
const FROM_ENV = 'correct"horse\\battery';
/** The last one stands in a text that is itself JSON, where the line break before it ends with the letter n. */
const BOTH = `${PATTERN} and ${FROM_ENV} and ${JSON.stringify({ snippet: `// key\n${PATTERN}` })}`;
const HARMLESS = "src/task-notification-service.ts";

/** In the way it was, and in the way JSON prints it. */
const NEEDLES = [PATTERN, FROM_ENV, JSON.stringify(FROM_ENV).slice(1, -1)];

const at = new Date("2026-12-28T02:00:00Z");

/** Writes both secrets into every text that the functions of `db/` can store. */
function fill(store: Store): void {
  const { usdPerMillionTokens, ...calendar } = loadPricing();
  const flash = usdPerMillionTokens["deepseek-flash"];
  assert.ok(flash);
  const target = targetSchema.parse({ ...apiTarget, id: BOTH, messages: [{ role: "user", content: BOTH }] });
  const judge = { baseUrl: "https://example.com", apiKeyEnv: "MY_PROVIDER", model: "m", maxTokens: 1 };
  const runId = createRun(store, {
    suiteName: BOTH,
    suiteHash: "h1",
    target,
    graders: [graderSchema.parse({ type: "llm-judge", mode: "rubric", criteria: [BOTH], judge })],
    gradersHash: "h2",
    cases: [{ id: BOTH, tags: [BOTH], input: { [BOTH]: BOTH, file: HARMLESS }, expected: { text: BOTH } }],
    pricing: { ...calendar, usdPerMillionTokens: { [BOTH]: flash } },
    k: 1,
    label: BOTH,
    maxCostNusd: null,
    baselineRunId: null,
    startedAt: at,
  });
  const usage = { promptTokens: 1, promptCacheHitTokens: 0, completionTokens: 1 };
  const output = {
    text: BOTH,
    json: { [BOTH]: [BOTH] },
    latencyMs: 1,
    usage,
    responseModel: BOTH,
    systemFingerprint: BOTH,
    finishReason: BOTH,
  };
  saveAttempt(store, {
    runId,
    caseId: store.redact(BOTH),
    attemptIndex: 0,
    status: "error",
    error: { code: "http_status", message: BOTH },
    passed: false,
    request: { headers: { authorization: BOTH }, messages: [BOTH] },
    output,
    outputFiles: [BOTH, HARMLESS],
    responseCacheHit: false,
    costNusd: 1,
    spentNusd: 1,
    isPeak: true,
    startedAt: at,
    grades: [{ graderIndex: 0, type: "exact", passed: false, score: 0, details: { got: BOTH } }],
    judgeCalls: [
      {
        graderIndex: 0,
        callOrder: "single",
        status: "error",
        error: { code: "http_status", message: BOTH },
        request: { prompt: BOTH },
        responseText: BOTH,
        verdict: BOTH,
        responseCacheHit: false,
        usage,
        costNusd: 1,
        spentNusd: 1,
        isPeak: true,
        responseModel: BOTH,
        systemFingerprint: BOTH,
      },
    ],
  });
  finishRun(store, runId, "ungraded", at);
  writeCachedResponse(store, "key", { output, costNusd: 1 }, at);
}

/** All text columns as `table.column`, and those among them that hold one of the secrets. */
function searchColumns(db: DatabaseSync): { all: string[]; leaking: string[] } {
  const all: string[] = [];
  const leaking: string[] = [];
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all();
  for (const table of tables.map((row) => String(row["name"]))) {
    const rows = db.prepare(`SELECT * FROM ${table}`).all();
    assert.ok(rows.length > 0, `${table} has no row, so this test says nothing about it`);
    const columns = db.prepare("SELECT name FROM pragma_table_info(?) WHERE type = 'TEXT'").all(table);
    for (const column of columns.map((row) => String(row["name"]))) {
      all.push(`${table}.${column}`);
      const texts = rows.map((row) => String(row[column]));
      if (texts.some((text) => NEEDLES.some((needle) => text.includes(needle)))) leaking.push(`${table}.${column}`);
    }
  }
  return { all, leaking };
}

/** The secrets in the raw bytes, while the database is open: closing it would move the `-wal` into the file. */
function searchFiles(file: string): string[] {
  assert.ok(existsSync(`${file}-wal`), "the -wal file is there");
  const contents = [readFileSync(file), readFileSync(`${file}-wal`)];
  return NEEDLES.filter((needle) => contents.some((bytes) => bytes.includes(needle)));
}

function filled(t: TestContext, redact: Redact): { db: DatabaseSync; file: string } {
  const file = join(tempFolder(t), "secrets.db");
  const db = openForTest(t, file);
  fill({ db, redact });
  return { db, file };
}

/** Words, hashes and times of our own code. A new text column belongs either here or into `fill()`. */
const OWN = new Set([
  "pricing_snapshots.sha256",
  "pricing_snapshots.created_at",
  "runs.suite_hash",
  "runs.graders_hash",
  "runs.status",
  "runs.stop_reason",
  "runs.started_at",
  "runs.finished_at",
  "cases.case_hash",
  "attempts.status",
  "attempts.error_code",
  "attempts.started_at",
  "grades.type",
  "judge_calls.call_order",
  "judge_calls.status",
  "judge_calls.error_code",
  "response_cache.key",
  "response_cache.created_at",
]);

test("no secret is in a column, in the database file or in its -wal", (t) => {
  const redact = createRedactor({ MY_PROVIDER: FROM_ENV }, ["MY_PROVIDER"]);
  const { db, file } = filled(t, redact);
  assert.deepEqual(searchFiles(file), []);
  assert.deepEqual(searchColumns(db).leaking, []);
  const { files } = db.prepare("SELECT output_files_json AS files FROM attempts").get() as { files: string };
  const redacted = '[REDACTED] and [REDACTED] and {"snippet":"// key\\n[REDACTED]"}';
  assert.deepEqual(JSON.parse(files), [redacted, HARMLESS]);
});

test("the search above would find a secret in every text column and in the files", (t) => {
  const { db, file } = filled(t, String);
  assert.deepEqual(searchFiles(file), NEEDLES);
  const { all, leaking } = searchColumns(db);
  assert.deepEqual(leaking.toSorted(), all.filter((column) => !OWN.has(column)).toSorted());
});
