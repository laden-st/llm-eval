import type { DatabaseSync, SQLOutputValue } from "node:sqlite";

import { canonicalJson, sha256 } from "../canonical.ts";
import type { Case, Grade, Grader, Target, TargetErrorCode, TargetOutput, Usage } from "../contracts.ts";
import type { Pricing } from "../pricing/snapshot.ts";
import { redactDeep } from "../redact.ts";
import { caseHash } from "../suite.ts";
import { insert } from "./insert.ts";
import type { Store } from "./insert.ts";
import { withSnapshot, withTransaction } from "./open.ts";

export interface NewRun {
  suiteName: string;
  suiteHash: string;
  target: Target;
  graders: Grader[];
  gradersHash: string;
  cases: Case[];
  pricing: Pricing;
  k: number;
  label: string | null;
  maxCostNusd: number | null;
  baselineRunId: number | null;
  startedAt: Date;
}

/** Stores a run with its cases and prices, with the status `running`. Returns its id. */
export function createRun(store: Store, run: NewRun): number {
  return withTransaction(store.db, () => {
    const runId = insert(store, "INSERT", "runs", {
      suite_name: run.suiteName,
      suite_hash: run.suiteHash,
      target_id: run.target.id,
      target_json: run.target,
      graders_json: run.graders,
      graders_hash: run.gradersHash,
      label: run.label,
      k: run.k,
      case_count: run.cases.length,
      max_cost_nusd: run.maxCostNusd,
      baseline_run_id: run.baselineRunId,
      pricing_snapshot_id: savePricing(store, run.pricing, run.startedAt),
      status: "running",
      started_at: run.startedAt,
    });
    for (const one of run.cases) {
      insert(store, "INSERT", "cases", {
        run_id: runId,
        case_id: one.id,
        case_hash: caseHash(one),
        tags_json: one.tags,
        input_json: one.input,
        expected_json: one.expected,
      });
    }
    return runId;
  });
}

function savePricing(store: Store, pricing: Pricing, at: Date): number {
  const json = canonicalJson(redactDeep(store.redact, pricing));
  const hash = sha256(json);
  const found = store.db.prepare("SELECT id FROM pricing_snapshots WHERE sha256 = ?").get(hash);
  if (found) return Number(found["id"]);
  return insert(store, "INSERT", "pricing_snapshots", { sha256: hash, json, created_at: at });
}

export type StopReason = "budget" | "peak" | "ungraded" | "interrupted" | "crashed";

/** Without a reason to stop, the run is `completed`, otherwise `incomplete`. */
export function finishRun({ db }: Store, runId: number, stopReason: StopReason | null, finishedAt: Date): void {
  const { changes } = db
    .prepare("UPDATE runs SET status = ?, stop_reason = ?, finished_at = ? WHERE id = ? AND status = 'running'")
    .run(stopReason === null ? "completed" : "incomplete", stopReason, finishedAt.toISOString(), runId);
  if (changes !== 1) throw new Error(`There is no running run ${runId}`);
}

export interface NewAttempt {
  runId: number;
  caseId: string;
  attemptIndex: number;
  status: "ok" | "error" | "ungraded";
  error: { code: TargetErrorCode; message: string } | null;
  passed: boolean | null;
  request: unknown;
  output: TargetOutput | null;
  outputFiles: string[] | null;
  responseCacheHit: boolean;
  costNusd: number | null;
  spentNusd: number | null;
  isPeak: boolean | null;
  startedAt: Date;
  /** In the order of the graders of the suite, with an entry for each grader that gave a grade. */
  grades: (Grade & { graderIndex: number })[];
  judgeCalls: NewJudgeCall[];
}

export interface NewJudgeCall {
  graderIndex: number;
  callOrder: "single" | "AB" | "BA";
  status: "ok" | "error";
  error: { code: TargetErrorCode; message: string } | null;
  request: unknown;
  responseText: string | null;
  verdict: string | null;
  responseCacheHit: boolean;
  usage: Usage | null;
  costNusd: number | null;
  spentNusd: number | null;
  isPeak: boolean | null;
  responseModel: string | null;
  systemFingerprint: string | null;
}

/** Stores an attempt with its grades and judge calls in one transaction. Returns its id. */
export function saveAttempt(store: Store, attempt: NewAttempt): number {
  return withTransaction(store.db, () => {
    const { output } = attempt;
    const attemptId = insert(store, "INSERT", "attempts", {
      run_id: attempt.runId,
      case_id: attempt.caseId,
      attempt_index: attempt.attemptIndex,
      status: attempt.status,
      error_code: attempt.error?.code,
      error_message: attempt.error?.message,
      passed: attempt.passed,
      request_json: attempt.request,
      output_text: output?.text,
      output_files_json: attempt.outputFiles,
      latency_ms: output?.latencyMs,
      response_cache_hit: attempt.responseCacheHit,
      ...usageColumns(output?.usage),
      cost_nusd: attempt.costNusd,
      spent_nusd: attempt.spentNusd,
      is_peak: attempt.isPeak,
      response_model: output?.responseModel,
      system_fingerprint: output?.systemFingerprint,
      finish_reason: output?.finishReason,
      started_at: attempt.startedAt,
    });
    for (const grade of attempt.grades) {
      insert(store, "INSERT", "grades", {
        attempt_id: attemptId,
        grader_index: grade.graderIndex,
        type: grade.type,
        passed: grade.passed,
        score: grade.score,
        details_json: grade.details,
      });
    }
    for (const call of attempt.judgeCalls) {
      insert(store, "INSERT", "judge_calls", {
        attempt_id: attemptId,
        grader_index: call.graderIndex,
        call_order: call.callOrder,
        status: call.status,
        error_code: call.error?.code,
        error_message: call.error?.message,
        request_json: call.request,
        response_text: call.responseText,
        verdict: call.verdict,
        response_cache_hit: call.responseCacheHit,
        ...usageColumns(call.usage),
        cost_nusd: call.costNusd,
        spent_nusd: call.spentNusd,
        is_peak: call.isPeak,
        response_model: call.responseModel,
        system_fingerprint: call.systemFingerprint,
      });
    }
    return attemptId;
  });
}

function usageColumns(usage: Usage | null | undefined): Record<string, number | undefined> {
  return {
    prompt_tokens: usage?.promptTokens,
    prompt_cache_hit_tokens: usage?.promptCacheHitTokens,
    completion_tokens: usage?.completionTokens,
    reasoning_tokens: usage?.reasoningTokens,
  };
}

export interface FinishedRun {
  id: number;
  /** With judge calls and retries. */
  spentNusd: number;
  /** Attempts and judge calls whose cost is unknown. They are not in `spentNusd`. */
  unpricedCalls: number;
}

/** The last completed run of a suite and target: the default baseline, and what the estimate shows next to its bound. */
export function lastCompletedRun({ db, redact }: Store, suiteName: string, targetId: string): FinishedRun | null {
  const run = db
    .prepare(
      "SELECT id FROM runs WHERE suite_name = ? AND target_id = ? AND status = 'completed' ORDER BY id DESC LIMIT 1",
    )
    .get(redact(suiteName), redact(targetId));
  if (!run) return null;
  const id = Number(run["id"]);
  const sums = db
    .prepare(
      `SELECT coalesce(sum(spent_nusd), 0) AS spent, count(*) - count(spent_nusd) AS unpriced
       FROM (
         SELECT spent_nusd FROM attempts WHERE run_id = :id
         UNION ALL
         SELECT judge_calls.spent_nusd FROM judge_calls JOIN attempts ON attempts.id = attempt_id WHERE run_id = :id
       )`,
    )
    .get({ id }) as { spent: number; unpriced: number };
  return { id, spentNusd: sums.spent, unpricedCalls: sums.unpriced };
}

export type StoredJudgeCall = Pick<
  NewJudgeCall,
  | "graderIndex"
  | "callOrder"
  | "status"
  | "verdict"
  | "responseCacheHit"
  | "usage"
  | "costNusd"
  | "spentNusd"
  | "isPeak"
>;

export interface StoredAttempt extends Pick<
  NewAttempt,
  "attemptIndex" | "status" | "error" | "passed" | "responseCacheHit" | "costNusd" | "spentNusd" | "isPeak" | "grades"
> {
  outputText: string | null;
  latencyMs: number | null;
  usage: Usage | null;
  judgeCalls: StoredJudgeCall[];
}

export interface StoredCase {
  caseId: string;
  caseHash: string;
  attempts: StoredAttempt[];
}

/** A run without its cases. */
export interface RunInfo {
  id: number;
  suiteName: string;
  targetId: string;
  target: Target;
  graders: Grader[];
  gradersHash: string;
  label: string | null;
  k: number;
  baselineRunId: number | null;
  /** An ISO string in UTC. */
  startedAt: string;
  /** `null` while the run is `running`, also if its process was killed. */
  finishedAt: string | null;
  status: "running" | "completed" | "incomplete";
  stopReason: StopReason | null;
}

/** What the statistics, a comparison, the judge and the reports need of a run. */
export interface StoredRun extends RunInfo {
  /** In the order of the dataset. A case can have fewer than `k` attempts. */
  cases: StoredCase[];
}

export type DetailedJudgeCall = StoredJudgeCall &
  Pick<NewJudgeCall, "error" | "request" | "responseText" | "responseModel" | "systemFingerprint">;

/** An attempt with everything that was stored of it. */
export interface DetailedAttempt extends StoredAttempt, Pick<NewAttempt, "request" | "outputFiles"> {
  finishReason: string | null;
  responseModel: string | null;
  systemFingerprint: string | null;
  /** An ISO string in UTC. */
  startedAt: string;
  judgeCalls: DetailedJudgeCall[];
}

type Row = Record<string, SQLOutputValue>;

/** All runs, the newest first. */
export function listRuns(db: DatabaseSync): RunInfo[] {
  return db.prepare("SELECT * FROM runs ORDER BY id DESC").all().map(runFrom);
}

/** `null` if there is no such run. Every text is as it was stored, that is, redacted, also the ids of the cases. */
export function readRun(db: DatabaseSync, runId: number): StoredRun | null {
  // Another process can be writing this run: its status, attempts and grades have to be of the same moment.
  return withSnapshot(db, () => {
    const run = db.prepare("SELECT * FROM runs WHERE id = ?").get(runId);
    if (!run) return null;
    const attempts = Map.groupBy(attemptRows(db, WITHOUT_REQUESTS, "run_id = ?", [runId]), ({ row }) => row["case_id"]);
    const cases = db.prepare("SELECT case_id, case_hash FROM cases WHERE run_id = ? ORDER BY rowid").all(runId);
    return {
      ...runFrom(run),
      cases: cases.map((one) => ({
        caseId: String(one["case_id"]),
        caseHash: String(one["case_hash"]),
        attempts: (attempts.get(one["case_id"]) ?? []).map(attemptFrom),
      })),
    };
  });
}

/** The attempts of one case, by its id as it was stored. Empty if there is no such case, or if it never ran. */
export function readAttempts(db: DatabaseSync, runId: number, caseId: string): DetailedAttempt[] {
  const found = withSnapshot(db, () => attemptRows(db, EVERYTHING, "run_id = ? AND case_id = ?", [runId, caseId]));
  return found.map(detailedAttemptFrom);
}

function detailedAttemptFrom(attempt: AttemptRows): DetailedAttempt {
  const { row, judgeCalls } = attempt;
  return {
    ...attemptFrom(attempt),
    request: JSON.parse(String(row["request_json"])) as unknown,
    outputFiles: JSON.parse(textIn(row, "output_files_json") ?? "null") as string[] | null,
    finishReason: textIn(row, "finish_reason"),
    responseModel: textIn(row, "response_model"),
    systemFingerprint: textIn(row, "system_fingerprint"),
    startedAt: String(row["started_at"]),
    judgeCalls: judgeCalls.map(detailedJudgeCallFrom),
  };
}

function detailedJudgeCallFrom(row: Row): DetailedJudgeCall {
  return {
    ...judgeCallFrom(row),
    error: errorIn(row),
    request: JSON.parse(String(row["request_json"])) as unknown,
    responseText: textIn(row, "response_text"),
    responseModel: textIn(row, "response_model"),
    systemFingerprint: textIn(row, "system_fingerprint"),
  };
}

interface AttemptRows {
  row: Row;
  grades: Row[];
  judgeCalls: Row[];
}

interface Columns {
  attempts: string;
  judgeCalls: string;
}

const EVERYTHING: Columns = { attempts: "*", judgeCalls: "judge_calls.*" };
const CALL_COLUMNS = [
  "status",
  "response_cache_hit",
  "prompt_tokens",
  "prompt_cache_hit_tokens",
  "completion_tokens",
  "reasoning_tokens",
  "cost_nusd",
  "spent_nusd",
  "is_peak",
];
/** For whole runs. With long contexts, the requests are most of the database, and nothing that reads a run needs them. */
const WITHOUT_REQUESTS: Columns = {
  attempts: [
    ...CALL_COLUMNS,
    "id",
    "case_id",
    "attempt_index",
    "error_code",
    "error_message",
    "passed",
    "output_text",
    "latency_ms",
  ].join(", "),
  judgeCalls: [...CALL_COLUMNS, "attempt_id", "grader_index", "call_order", "verdict"]
    .map((name) => `judge_calls.${name}`)
    .join(", "),
};

/** `where` chooses attempts by their columns. Three reads, so it has to be called inside a snapshot. */
function attemptRows(db: DatabaseSync, columns: Columns, where: string, values: (number | string)[]): AttemptRows[] {
  const all = (sql: string) => db.prepare(sql).all(...values);
  const joined = `JOIN attempts ON attempts.id = attempt_id WHERE ${where} ORDER BY grader_index`;
  const attempts = all(`SELECT ${columns.attempts} FROM attempts WHERE ${where} ORDER BY attempt_index`);
  const grades = byAttempt(all(`SELECT grades.* FROM grades ${joined}`));
  const judgeCalls = byAttempt(all(`SELECT ${columns.judgeCalls} FROM judge_calls ${joined}, judge_calls.id`));
  return attempts.map((row) => ({
    row,
    grades: grades.get(row["id"]) ?? [],
    judgeCalls: judgeCalls.get(row["id"]) ?? [],
  }));
}

function byAttempt(rows: Row[]): Map<SQLOutputValue | undefined, Row[]> {
  return Map.groupBy(rows, (row) => row["attempt_id"]);
}

function runFrom(row: Row): RunInfo {
  return {
    id: Number(row["id"]),
    suiteName: String(row["suite_name"]),
    targetId: String(row["target_id"]),
    target: JSON.parse(String(row["target_json"])) as Target,
    graders: JSON.parse(String(row["graders_json"])) as Grader[],
    gradersHash: String(row["graders_hash"]),
    label: textIn(row, "label"),
    k: Number(row["k"]),
    baselineRunId: numberIn(row, "baseline_run_id"),
    startedAt: String(row["started_at"]),
    finishedAt: textIn(row, "finished_at"),
    status: row["status"] as RunInfo["status"],
    stopReason: row["stop_reason"] as RunInfo["stopReason"],
  };
}

function attemptFrom({ row, grades, judgeCalls }: AttemptRows): StoredAttempt {
  return {
    ...callFrom(row),
    attemptIndex: Number(row["attempt_index"]),
    status: row["status"] as StoredAttempt["status"],
    error: errorIn(row),
    passed: booleanIn(row, "passed"),
    outputText: textIn(row, "output_text"),
    latencyMs: numberIn(row, "latency_ms"),
    grades: grades.map((grade) => ({
      graderIndex: Number(grade["grader_index"]),
      type: grade["type"] as Grade["type"],
      passed: booleanIn(grade, "passed"),
      score: numberIn(grade, "score"),
      details: JSON.parse(String(grade["details_json"])) as Grade["details"],
    })),
    judgeCalls: judgeCalls.map(judgeCallFrom),
  };
}

function judgeCallFrom(row: Row): StoredJudgeCall {
  return {
    ...callFrom(row),
    graderIndex: Number(row["grader_index"]),
    callOrder: row["call_order"] as StoredJudgeCall["callOrder"],
    status: row["status"] as StoredJudgeCall["status"],
    verdict: textIn(row, "verdict"),
  };
}

/** The columns that attempts and judge calls have in common. */
function callFrom(row: Row): Pick<StoredJudgeCall, "responseCacheHit" | "usage" | "costNusd" | "spentNusd" | "isPeak"> {
  const promptTokens = numberIn(row, "prompt_tokens");
  const reasoningTokens = numberIn(row, "reasoning_tokens");
  return {
    responseCacheHit: row["response_cache_hit"] === 1,
    usage:
      promptTokens === null
        ? null
        : {
            promptTokens,
            promptCacheHitTokens: Number(row["prompt_cache_hit_tokens"]),
            completionTokens: Number(row["completion_tokens"]),
            ...(reasoningTokens !== null && { reasoningTokens }),
          },
    costNusd: numberIn(row, "cost_nusd"),
    spentNusd: numberIn(row, "spent_nusd"),
    isPeak: booleanIn(row, "is_peak"),
  };
}

function errorIn(row: Row): StoredAttempt["error"] {
  const code = row["error_code"] as TargetErrorCode | null;
  return code === null ? null : { code, message: String(row["error_message"]) };
}

function numberIn(row: Row, column: string): number | null {
  return row[column] === null ? null : Number(row[column]);
}

function textIn(row: Row, column: string): string | null {
  return row[column] === null ? null : String(row[column]);
}

function booleanIn(row: Row, column: string): boolean | null {
  return row[column] === null ? null : row[column] === 1;
}
