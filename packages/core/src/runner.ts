import { resolve } from "node:path";

import { apiKeyNames, ConfigError } from "./contracts.ts";
import type { Case, Grade, Grader, Suite, Target } from "./contracts.ts";
import type { Store } from "./db/insert.ts";
import { responseCacheKey } from "./db/response-cache.ts";
import { createRun, finishRun, readRun, saveAttempt } from "./db/runs.ts";
import type { NewAttempt, StopReason, StoredRun } from "./db/runs.ts";
import { gradeCitations, loadManifest } from "./graders/citations.ts";
import type { Manifest } from "./graders/citations.ts";
import { gradeDeterministic } from "./graders/deterministic.ts";
import type { Graded } from "./graders/deterministic.ts";
import { gradeByJudge, judgeRequests } from "./graders/judge.ts";
import type { Judged, JudgeResult } from "./graders/judge.ts";
import { gradeRetrieval } from "./graders/retrieval.ts";
import { createBudget } from "./pricing/budget.ts";
import { estimateRun } from "./pricing/estimate.ts";
import type { Estimate } from "./pricing/estimate.ts";
import { prepareProgram } from "./process.ts";
import type { Env } from "./process.ts";
import type { Redact } from "./redact.ts";
import { caseHash } from "./suite.ts";
import type { LoadedSuite } from "./suite.ts";
import { rankedFiles } from "./targets/answer.ts";
import { ask, askChat, paidRequest } from "./targets/ask.ts";
import type { Answer, AskContext, Halt, Question } from "./targets/ask.ts";
import { callCli } from "./targets/cli.ts";
import { openMcp } from "./targets/mcp.ts";
import type { McpSession } from "./targets/mcp.ts";
import { chatRequest, MAX_TRIES } from "./targets/openai.ts";
import { commandOf, fillTarget } from "./template.ts";

const MAX_K = 100;
const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 16;

/** What decides which requests a run can make. */
export interface PlanOptions {
  /** By default the first target of the suite. */
  targetId?: string | undefined;
  /** By default the `k` of the suite. */
  k?: number | undefined;
  /** `--max-cost` */
  maxCostNusd?: number | null;
  baselineRunId?: number | null;
}

export interface RunOptions extends PlanOptions {
  /** `--root`: the `cwd` of a program must be inside it. */
  root: string;
  env: Env;
  concurrency?: number | undefined;
  label?: string | null;
  requireOffPeak?: boolean;
  /** `false` for `--no-cache`. */
  readCache?: boolean;
  signal?: AbortSignal | undefined;
  now?: () => Date;
  random?: () => number;
  /** For what the user has to hear and what does not change a result. Redacted, and each message only once. */
  warn: (message: string) => void;
  /** After each attempt that was stored. `total` is the number of attempts in the plan. */
  progress?: ((done: number, total: number) => void) | undefined;
}

export interface RunResult {
  runId: number;
  /** `null` if the run is completed, otherwise why it is incomplete. */
  stopReason: StopReason | null;
}

/** The most that a run can cost. Refuses `--max-cost` if the target or a judge has no price. */
export function estimateSuite(
  { suite, cases, pricing }: LoadedSuite,
  options: PlanOptions & { redact: Redact; at: Date },
): Estimate {
  const { maxCostNusd = null, baselineRunId = null, redact, at } = options;
  const target = targetOf(suite, options.targetId);
  const tries = attemptsOf(suite, options.k) * MAX_TRIES;
  const hasBaseline = baselineRunId !== null;
  const requests = cases.flatMap((one) => {
    const asked =
      target.type === "openai-compat" ? [{ ...paidRequest(target, fillTarget(target, one.input)), times: tries }] : [];
    const judged = suite.graders.flatMap((grader) => {
      if (grader.type !== "llm-judge") return [];
      const request = judgeRequests(grader, one, { redact, hasBaseline });
      return [{ ...request, times: request.times * tries }];
    });
    return [...asked, ...judged];
  });
  return estimateRun(requests, pricing, { maxCostNusd, at });
}

/**
 * Runs all attempts of a suite and stores them. A mistake of the user is a `ConfigError` before the first call, if it can be seen then.
 * Errors of the target, the budget, the peak and Ctrl+C are no exceptions: the run says what came of it.
 */
export async function runSuite(loaded: LoadedSuite, store: Store, options: RunOptions): Promise<RunResult> {
  const { suite, dir, cases, pricing } = loaded;
  const { env, maxCostNusd = null, baselineRunId = null, now = () => new Date() } = options;
  const target = targetOf(suite, options.targetId);
  const k = attemptsOf(suite, options.k);
  const concurrency = wholeNumber("concurrency", options.concurrency ?? DEFAULT_CONCURRENCY, MAX_CONCURRENCY);
  if (maxCostNusd !== null && !(Number.isSafeInteger(maxCostNusd) && maxCostNusd >= 0)) {
    throw new ConfigError(`--max-cost is not an amount in whole nUSD: ${maxCostNusd}`);
  }
  const warn = warnOnce(options.warn, store.redact);

  const { warnings } = estimateSuite(loaded, { ...options, redact: store.redact, at: now() });
  for (const warning of warnings) warn(warning);
  const missingKey = apiKeyNames({ targets: [target], graders: suite.graders }).find((name) => !env[name]?.trim());
  if (missingKey !== undefined) throw new ConfigError(`The variable ${missingKey} is not set`);
  const baseline = baselineRunId === null ? null : readRun(store.db, baselineRunId);
  if (baselineRunId !== null && baseline === null) throw new ConfigError(`There is no run ${baselineRunId}`);
  const manifests = suite.graders.map((grader) =>
    grader.type === "citations" ? loadManifest(resolve(dir, grader.manifest)) : null,
  );

  // Aborted if something unexpected happens, so that the other workers come to an end too.
  const crash = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, crash.signal]) : crash.signal;
  const context: AskContext = {
    store,
    pricing,
    budget: createBudget(maxCostNusd),
    env,
    requireOffPeak: options.requireOffPeak ?? false,
    readCache: options.readCache ?? true,
    signal,
    now,
    random: options.random,
    warn,
    running: new Map(),
  };
  const { questionFor, close } = openTarget(target, { loaded, root: options.root }, context);

  const runId = createRun(store, {
    suiteName: suite.name,
    suiteHash: loaded.suiteHash,
    target,
    graders: suite.graders,
    gradersHash: loaded.gradersHash,
    cases,
    pricing,
    k,
    label: options.label ?? null,
    maxCostNusd,
    baselineRunId,
    startedAt: now(),
  });

  const outcome: { halt: Halt | null; ungraded: boolean } = { halt: null, ungraded: false };
  const plan = cases.flatMap((one) => Array.from({ length: k }, (_, attemptIndex) => ({ one, attemptIndex })));
  const left = plan.values();
  let stored = 0;

  async function work(): Promise<void> {
    if (outcome.halt !== null) return;
    const next = left.next();
    if (next.done) return;
    // Also for an answer from the cache, which would need no request.
    if (signal.aborted) {
      outcome.halt = "interrupted";
      return;
    }
    await runAttempt(next.value.one, next.value.attemptIndex);
    await work();
  }

  async function runAttempt(one: Case, attemptIndex: number): Promise<void> {
    const startedAt = now();
    const { request, question } = questionFor(one, attemptIndex);
    const answer = await ask(question, context);
    outcome.halt ??= answer.halt;
    // It never began, so it is no attempt.
    if (answer.halt !== null && !answer.sent) return;
    const graded = answer.error === null ? await gradeAnswer(one, attemptIndex, answer) : NOTHING_GRADED;
    outcome.halt ??= graded.halt;
    const isUngraded = answer.halt !== null || graded.error !== null;
    outcome.ungraded ||= isUngraded;
    saveAttempt(store, {
      runId,
      caseId: one.id,
      attemptIndex,
      status: isUngraded ? "ungraded" : answer.error === null ? "ok" : "error",
      error: answer.error ?? graded.error,
      passed: isUngraded ? null : answer.error === null && graded.grades.every(({ passed }) => passed !== false),
      request,
      output: answer.output,
      outputFiles: answer.value,
      responseCacheHit: answer.responseCacheHit,
      costNusd: answer.costNusd,
      spentNusd: answer.spentNusd,
      isPeak: answer.isPeak,
      startedAt,
      grades: graded.grades,
      judgeCalls: graded.judgeCalls,
    });
    stored += 1;
    options.progress?.(stored, plan.length);
  }

  async function gradeAnswer(one: Case, attemptIndex: number, answer: Answer<string[] | null>): Promise<GradedAnswer> {
    const { output, value: files, costNusd } = answer;
    if (output === null) throw new Error("An answer without an error has no output");
    const grades = suite.graders.flatMap((grader, graderIndex) =>
      grader.type === "llm-judge"
        ? []
        : [{ graderIndex, ...gradeAlone(grader, { output, files, costNusd }, one, manifests[graderIndex] ?? null) }],
    );
    const judged: Judged = {
      input: one.input,
      answer: output.text,
      reference: one.expected.reference,
      baseline: baselineAnswer(baseline, one, attemptIndex, store.redact),
    };
    const result: GradedAnswer = { grades, judgeCalls: [], error: null, halt: null };
    // One after the other, and not after a failed one: the attempt is ungraded then, whatever the rest says.
    const judgeFrom = async (graderIndex: number): Promise<void> => {
      const grader = suite.graders[graderIndex];
      if (grader === undefined) return;
      if (grader.type === "llm-judge") {
        const { grade, error, halt, calls } = await gradeByJudge(grader, judged, context);
        for (const call of calls) result.judgeCalls.push({ graderIndex, ...call });
        Object.assign(result, { error, halt });
        if (grade === null) return;
        grades.push({ graderIndex, ...grade });
      }
      await judgeFrom(graderIndex + 1);
    };
    await judgeFrom(0);
    grades.sort((a, b) => a.graderIndex - b.graderIndex);
    return result;
  }

  try {
    const workers = Array.from({ length: concurrency }, () =>
      work().catch((error: unknown) => {
        crash.abort();
        throw error;
      }),
    );
    const failed = (await Promise.allSettled(workers)).find((worker) => worker.status === "rejected");
    if (failed) throw failed.reason;
    const stopReason = outcome.halt ?? (outcome.ungraded ? "ungraded" : null);
    finishRun(store, runId, stopReason, now());
    return { runId, stopReason };
  } catch (error) {
    try {
      finishRun(store, runId, "crashed", now());
    } catch (second) {
      warn(`The run ${runId} could not be marked as crashed: ${(second as Error).message}`);
    }
    throw error;
  } finally {
    await close();
  }
}

type GradedAnswer = Pick<NewAttempt, "grades" | "judgeCalls"> & Pick<JudgeResult, "error" | "halt">;
const NOTHING_GRADED: GradedAnswer = { grades: [], judgeCalls: [], error: null, halt: null };

export function targetOf({ targets }: Suite, id: string | undefined): Target {
  const target = id === undefined ? targets[0] : targets.find((one) => one.id === id);
  if (target) return target;
  throw new ConfigError(`There is no target ${id}. The suite has: ${targets.map((one) => one.id).join(", ")}`);
}

function attemptsOf(suite: Suite, k = suite.k): number {
  return wholeNumber("k", k, MAX_K);
}

function wholeNumber(name: string, value: number, max: number): number {
  if (Number.isInteger(value) && value >= 1 && value <= max) return value;
  throw new ConfigError(`${name} must be a whole number from 1 to ${max}, not ${value}`);
}

function warnOnce(warn: RunOptions["warn"], redact: Redact): RunOptions["warn"] {
  const said = new Set<string>();
  return (message) => {
    const text = redact(message);
    if (said.has(text)) return;
    said.add(text);
    warn(text);
  };
}

interface OpenTarget {
  /** What is asked for an attempt. The value of the answer are its ranked files, or `null` if the target has no `files`. */
  questionFor: (one: Case, attemptIndex: number) => { request: unknown; question: Question<string[] | null> };
  close: () => Promise<void>;
}

/** Checks the program of a target. Nothing is started before the first question that the response cache cannot answer. */
function openTarget(
  target: Target,
  { loaded, root }: { loaded: LoadedSuite; root: string },
  context: AskContext,
): OpenTarget {
  const { store, env, signal, warn } = context;
  const { redact } = store;
  const { dir, suite } = loaded;
  const prepare = (place: Parameters<typeof prepareProgram>[0]) =>
    prepareProgram(place, { root, dir, env, keyNames: apiKeyNames(suite) });
  const keyFor = ({ input }: Case, sent: unknown, attemptIndex: number) =>
    responseCacheKey(target, { dir, input, sent, attemptIndex });

  switch (target.type) {
    case "openai-compat":
      return {
        questionFor: (one, attemptIndex) => {
          const messages = fillTarget(target, one.input);
          const send: Question<null>["send"] = (bill) => askChat(target, messages, bill, context);
          const key = keyFor(one, messages, attemptIndex);
          return { request: chatRequest(target, messages), question: { key, send, read: () => null } };
        },
        close: async () => {},
      };
    case "cli": {
      const program = prepare(target);
      return {
        questionFor: (one, attemptIndex) => {
          const args = fillTarget(target, one.input);
          const { files } = commandOf(target, one.input);
          const send: Question<null>["send"] = (bill) => {
            bill.sent = true;
            return callCli(target, one.input, { program, redact, signal });
          };
          const question = {
            key: keyFor(one, args, attemptIndex),
            send,
            read: (output: Graded["output"]) => (files ? rankedFiles(output, files) : null),
          };
          return { request: { program: target.program, cwd: target.cwd, args }, question };
        },
        close: async () => {},
      };
    }
    case "mcp": {
      const program = target.transport === "stdio" ? prepare(target) : null;
      const { files } = target;
      // One session for all attempts. If it cannot be opened, every attempt gets the same error.
      const opened: { session: Promise<McpSession> | null } = { session: null };
      return {
        questionFor: (one, attemptIndex) => {
          const args = fillTarget(target, one.input);
          const send: Question<null>["send"] = async (bill) => {
            bill.sent = true;
            opened.session ??= openMcp(target, { program, env, redact, signal });
            return (await opened.session).call(one.input, signal);
          };
          const question = {
            key: keyFor(one, args, attemptIndex),
            send,
            read: (output: Graded["output"]) => (files ? rankedFiles(output, files) : null),
          };
          return { request: { tool: target.tool, arguments: args }, question };
        },
        close: async () => {
          // A session that could not be opened has closed itself, and its error is that of the attempts.
          const session = await opened.session?.catch(() => null);
          await session?.close().catch((error: Error) => warn(`The MCP server ${target.id}: ${error.message}`));
        },
      };
    }
  }
}

/** Every grader except the judge. */
function gradeAlone(
  grader: Exclude<Grader, { type: "llm-judge" }>,
  answer: Graded,
  { expected }: Case,
  manifest: Manifest | null,
): Grade {
  switch (grader.type) {
    case "citations":
      if (manifest === null) throw new Error("The grader citations ran without its manifest");
      return gradeCitations(grader, answer.output.text, manifest);
    case "recall":
    case "precision":
    case "hit":
    case "ndcg":
    case "mrr":
      if (answer.files === null) throw new Error(`The grader ${grader.type} ran without files`);
      return gradeRetrieval(grader, answer.files, expected);
    default:
      return gradeDeterministic(grader, answer, expected);
  }
}

/** The answer that a pairwise judge compares with. The ids of a stored run are redacted. */
function baselineAnswer(
  baseline: StoredRun | null,
  one: Case,
  attemptIndex: number,
  redact: Redact,
): Judged["baseline"] {
  if (baseline === null) return { missing: "the run has no baseline" };
  const before = baseline.cases.find(({ caseId }) => caseId === redact(one.id));
  if (!before) return { missing: `run ${baseline.id} does not have this case` };
  if (before.caseHash !== caseHash(one)) return { missing: `the case has changed since run ${baseline.id}` };
  const attempt = before.attempts.find((other) => other.attemptIndex === attemptIndex);
  if (!attempt) return { missing: `run ${baseline.id} does not have this attempt` };
  if (attempt.status !== "ok" || attempt.outputText === null) {
    const state = attempt.status === "ungraded" ? "ungraded" : "an error";
    return { missing: `this attempt of run ${baseline.id} is ${state}` };
  }
  return { answer: attempt.outputText };
}
