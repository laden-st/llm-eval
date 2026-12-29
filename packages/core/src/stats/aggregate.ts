import type { Grader, Usage } from "../contracts.ts";
import type { RunInfo, StoredAttempt, StoredCase, StoredRun } from "../db/runs.ts";
import { pairResult } from "../graders/judge.ts";

/** The formulas are in docs/METHODOLOGY.md. What cannot be computed is `null`, never a guess. */

export type Verdict = "pass" | "fail" | "flaky";

export interface CaseSummary {
  caseId: string;
  /** Without the ungraded ones. */
  attempts: number;
  passed: number;
  ungraded: number;
  /** `null`, like the pass rate, if no attempt was graded. */
  verdict: Verdict | null;
  passRate: number | null;
}

export interface RunSummary {
  cases: CaseSummary[];
  verdicts: Record<Verdict, number>;
  /** The mean over the cases with a graded attempt. */
  passRate: number | null;
  k: number;
  /** At least one of `k` attempts passes; `null` if a case has fewer than `k`. */
  passAtK: number | null;
  /** All of `k` attempts pass. */
  passHatK: number | null;
  ungradedAttempts: number;
  /** Attempts of the plan that never ran. */
  missingAttempts: number;
  /** For each grader that gives a score: the mean over the cases that have one. */
  scores: { graderIndex: number; type: Grader["type"]; mean: number; cases: number }[];
  /** Of the answers that were made in this run. */
  latencyMs: { answers: number; p50: number | null; p95: number | null; p99: number | null };
  /** Like `totalSpentUsd`, `null` if there are calls and no amount is known: 0 would look free. */
  totalCostUsd: number | null;
  /** Answers and judge calls that are missing in `totalCostUsd`, because their price or their tokens are not known. */
  callsWithoutCost: number;
  totalSpentUsd: number | null;
  callsWithoutSpent: number;
  costPerPass: number | null;
  promptCacheHitRate: number | null;
  responseCacheHitRate: number | null;
  peakShare: number | null;
  judgeConsistency: number | null;
}

/** A run without the answers, for everything that shows its numbers. */
export interface RunOverview {
  run: RunInfo;
  summary: RunSummary;
}

export function overviewOf(stored: StoredRun, k = stored.k): RunOverview {
  const { cases: _cases, ...run } = stored;
  return { run, summary: summarizeRun(stored, k) };
}

export function summarizeRun(run: StoredRun, k = run.k): RunSummary {
  if (!Number.isInteger(k) || k < 1) throw new RangeError(`Not a number of attempts: ${k}`);
  const cases = run.cases.map(summarizeCase);
  const attempts = run.cases.flatMap((one) => one.attempts);
  const calls = [...attempts, ...attempts.flatMap(({ judgeCalls }) => judgeCalls)];
  const answers = attempts.filter(({ outputText }) => outputText !== null);

  const verdicts = { pass: 0, fail: 0, flaky: 0 };
  for (const { verdict } of cases) if (verdict !== null) verdicts[verdict] += 1;
  const cost = usdOf(calls.map(({ costNusd }) => costNusd));
  const spent = usdOf(calls.map(({ spentNusd }) => spentNusd));
  const usages = calls.flatMap(({ usage }) => usage ?? []);
  const priced = calls.filter(({ isPeak }) => isPeak !== null);
  const pairs = attempts.flatMap(judgedPairs);

  return {
    cases,
    verdicts,
    passRate: meanOf(cases.flatMap(({ passRate }) => passRate ?? [])),
    k,
    passAtK: meanOfAll(cases.map((one) => passAtK(one.attempts, one.passed, k))),
    passHatK: meanOfAll(cases.map((one) => passHatK(one.attempts, one.passed, k))),
    ungradedAttempts: attempts.filter(({ status }) => status === "ungraded").length,
    missingAttempts: run.cases.length * run.k - attempts.length,
    scores: run.graders.flatMap(({ type }, graderIndex) => {
      const scores = run.cases.flatMap((one) => meanScore(one, graderIndex) ?? []);
      const mean = meanOf(scores);
      return mean === null ? [] : [{ graderIndex, type, mean, cases: scores.length }];
    }),
    latencyMs: latencyOf(answers),
    totalCostUsd: cost.usd,
    callsWithoutCost: cost.unknown,
    totalSpentUsd: spent.usd,
    callsWithoutSpent: spent.unknown,
    costPerPass: cost.usd === null || cost.unknown > 0 ? null : share(cost.usd, verdicts.pass),
    promptCacheHitRate: share(sumOf(usages.map(cacheHits)), sumOf(usages.map(({ promptTokens }) => promptTokens))),
    responseCacheHitRate: share(answers.filter(({ responseCacheHit }) => responseCacheHit).length, answers.length),
    peakShare: share(priced.filter(({ isPeak }) => isPeak).length, priced.length),
    judgeConsistency: share(pairs.filter((result) => result !== "inconsistent").length, pairs.length),
  };
}

export function summarizeCase(one: StoredCase): CaseSummary {
  const graded = gradedAttempts(one);
  const passed = graded.filter((attempt) => attempt.passed).length;
  const attempts = graded.length;
  return {
    caseId: one.caseId,
    attempts,
    passed,
    ungraded: one.attempts.length - attempts,
    verdict: attempts === 0 ? null : passed === attempts ? "pass" : passed === 0 ? "fail" : "flaky",
    passRate: share(passed, attempts),
  };
}

export function gradedAttempts(one: StoredCase): StoredAttempt[] {
  return one.attempts.filter(({ status }) => status !== "ungraded");
}

/** The mean score of one grader over the attempts of a case. An attempt without an answer has no score. */
export function meanScore(one: StoredCase, graderIndex: number): number | null {
  const scores = gradedAttempts(one).map(
    ({ grades }) => grades.find((grade) => grade.graderIndex === graderIndex)?.score ?? null,
  );
  return meanOf(scores.filter((score) => score !== null));
}

/** Unbiased: of all choices of `k` out of `n` attempts, `c` of which passed, the share with at least one that passed. */
export function passAtK(n: number, c: number, k: number): number | null {
  return k > n ? null : 1 - shareOfChoices(n - c, n, k);
}

/** pass^k: the share of those choices where all passed. */
export function passHatK(n: number, c: number, k: number): number | null {
  return k > n ? null : shareOfChoices(c, n, k);
}

/** C(some, k) / C(all, k), without the two large numbers. */
function shareOfChoices(some: number, all: number, k: number): number {
  let result = 1;
  for (let taken = 0; taken < k; taken += 1) result *= Math.max(0, some - taken) / (all - taken);
  return result;
}

/** The nearest rank: the value at place `ceil(percent / 100 * n)` of a sorted list. */
export function percentile(sorted: ArrayLike<number>, percent: number): number | null {
  // Multiplied first: a percentage such as 0.07 is not exact, and a last digit too many would give the next place.
  return sorted[Math.max(1, Math.ceil((percent * sorted.length) / 100)) - 1] ?? null;
}

/** With fewer than 20 answers p95 is the maximum, and with fewer than 100 p99 is. That follows from the nearest rank. */
function latencyOf(answers: StoredAttempt[]): RunSummary["latencyMs"] {
  const sorted = answers
    .filter(({ responseCacheHit }) => !responseCacheHit)
    .flatMap(({ latencyMs }) => latencyMs ?? [])
    .toSorted((a, b) => a - b);
  return {
    answers: sorted.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
  };
}

/** The result of every pair of judge calls that has both verdicts. */
function judgedPairs({ judgeCalls }: StoredAttempt) {
  return judgeCalls.flatMap(({ callOrder, graderIndex, verdict }) => {
    if (callOrder !== "AB" || verdict === null) return [];
    const swapped = judgeCalls.find((call) => call.callOrder === "BA" && call.graderIndex === graderIndex);
    return swapped?.verdict ? [pairResult(verdict, swapped.verdict)] : [];
  });
}

function usdOf(amounts: (number | null)[]): { usd: number | null; unknown: number } {
  const known = amounts.filter((amount) => amount !== null);
  const unknown = amounts.length - known.length;
  return { usd: known.length === 0 && unknown > 0 ? null : sumOf(known) / 1e9, unknown };
}

/** As in `costOf()`: a provider can report more hits than tokens. */
function cacheHits({ promptCacheHitTokens, promptTokens }: Usage): number {
  return Math.min(promptCacheHitTokens, promptTokens);
}

function share(part: number, all: number): number | null {
  return all === 0 ? null : part / all;
}

export function sumOf(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0);
}

export function meanOf(values: number[]): number | null {
  return share(sumOf(values), values.length);
}

/** `null` if one is missing: the mean of the others would be the mean of a selection. */
function meanOfAll(values: (number | null)[]): number | null {
  const known = values.filter((value) => value !== null);
  return known.length < values.length ? null : meanOf(known);
}
