import type { Grader } from "../contracts.ts";
import type { StoredCase, StoredRun } from "../db/runs.ts";
import { gradedAttempts, meanOf, meanScore, overviewOf, percentile, sumOf, summarizeCase } from "./aggregate.ts";
import type { RunOverview, Verdict } from "./aggregate.ts";
import { seededRandom } from "./random.ts";

/** The formulas and how far to trust them are in docs/METHODOLOGY.md. */

const RESAMPLES = 10_000;
/** With fewer cases, a single changed one would look certain. */
const MIN_CASES = 10;
const SEED = 1;
const SIGNIFICANT = 0.05;
/** Means of the same scores in another order differ in the last digits. */
const SAME = 1e-9;

export type CaseClass = "regression" | "flaky" | "improvement" | "unchanged";
const CLASS_ORDER: CaseClass[] = ["regression", "flaky", "improvement", "unchanged"];

export interface ComparedCase {
  caseId: string;
  class: CaseClass;
  verdictA: Verdict;
  verdictB: Verdict;
  passRateA: number;
  passRateB: number;
  /** B minus A. */
  difference: number;
}

export interface SignTest {
  wins: number;
  losses: number;
  p: number;
}

export interface Bootstrap {
  /** The 95 % confidence interval of the mean difference. */
  low: number;
  high: number;
  p: number;
}

export interface ComparedMetric {
  /** The cases that have a value in both runs. */
  cases: number;
  meanA: number;
  meanB: number;
  difference: number;
  signTest: SignTest;
  /** `null` with fewer than 10 cases, or if all differences are equal. */
  bootstrap: Bootstrap | null;
}

export interface Gate {
  /** 0: no regression found, 1: regression, 3: no verdict. */
  exitCode: 0 | 1 | 3;
  reasons: string[];
}

export interface Comparison {
  runA: number;
  runB: number;
  /** Regressions first, then flaky, improvements and the rest; in each class the worst change first. */
  cases: ComparedCase[];
  excluded: { caseId: string; reason: string }[];
  /** `null` if no case could be paired. */
  passRate: ComparedMetric | null;
  /** For each grader that gives a score. Empty if the graders of the two runs differ. */
  scores: (ComparedMetric & { graderIndex: number; type: Grader["type"] })[];
  /** What the judge says about B against A, if A was the baseline of B. It has no influence on the gate. */
  againstBaseline: (SignTest & { graderIndex: number; ties: number })[];
  gate: Gate;
}

export interface ComparedSides {
  a: RunOverview;
  b: RunOverview;
  comparison: Comparison;
}

/** The comparison with the numbers of both runs, which are at the smaller `k`. */
export function compareSides(a: StoredRun, b: StoredRun): ComparedSides {
  const k = Math.min(a.k, b.k);
  return { a: overviewOf(a, k), b: overviewOf(b, k), comparison: compareRuns(a, b) };
}

export function compareRuns(a: StoredRun, b: StoredRun): Comparison {
  const { pairs, excluded } = pairCases(a, b);
  const cases = pairs
    .map(([one, other]) => compareCase(one, other))
    .toSorted((x, y) => CLASS_ORDER.indexOf(x.class) - CLASS_ORDER.indexOf(y.class) || x.difference - y.difference);
  const passRate = compareMetric(cases.map(({ passRateA, passRateB }) => [passRateA, passRateB]));
  const sameGraders = a.gradersHash === b.gradersHash;
  const scores = (sameGraders ? b.graders : []).flatMap((grader, graderIndex) => {
    // Only the new run can lose there, so it is no metric that both runs have.
    if (isAgainstBaseline(grader)) return [];
    const metric = compareMetric(
      pairs.flatMap(([one, other]): [number, number][] => {
        const [before, after] = [meanScore(one, graderIndex), meanScore(other, graderIndex)];
        return before === null || after === null ? [] : [[before, after]];
      }),
    );
    return metric === null ? [] : [{ graderIndex, type: grader.type, ...metric }];
  });
  return {
    runA: a.id,
    runB: b.id,
    cases,
    excluded,
    passRate,
    scores,
    againstBaseline: b.baselineRunId === a.id ? judgedAgainstBaseline(b) : [],
    gate: gateOf(a, b, cases, passRate),
  };
}

function pairCases(a: StoredRun, b: StoredRun) {
  const others = new Map(b.cases.map((one) => [one.caseId, one]));
  const known = new Set(a.cases.map(({ caseId }) => caseId));
  const pairs: [StoredCase, StoredCase][] = [];
  const excluded: Comparison["excluded"] = [];
  for (const one of a.cases) {
    const { caseId } = one;
    const other = others.get(caseId);
    if (!other) excluded.push({ caseId, reason: `missing in run ${b.id}` });
    else if (one.caseHash !== other.caseHash) excluded.push({ caseId, reason: "its input or expectation has changed" });
    else if (gradedAttempts(one).length === 0) excluded.push({ caseId, reason: `no graded attempt in run ${a.id}` });
    else if (gradedAttempts(other).length === 0) excluded.push({ caseId, reason: `no graded attempt in run ${b.id}` });
    else pairs.push([one, other]);
  }
  for (const { caseId } of b.cases) {
    if (!known.has(caseId)) excluded.push({ caseId, reason: `missing in run ${a.id}` });
  }
  return { pairs, excluded };
}

function compareCase(one: StoredCase, other: StoredCase): ComparedCase {
  const [before, after] = [summarizeCase(one), summarizeCase(other)];
  if (before.verdict === null || after.verdict === null || before.passRate === null || after.passRate === null) {
    throw new Error("A case without a graded attempt cannot be compared");
  }
  return {
    caseId: one.caseId,
    class: classOf(before.verdict, after.verdict),
    verdictA: before.verdict,
    verdictB: after.verdict,
    passRateA: before.passRate,
    passRateB: after.passRate,
    difference: after.passRate - before.passRate,
  };
}

function classOf(a: Verdict, b: Verdict): CaseClass {
  if (a === "flaky" || b === "flaky") return "flaky";
  if (a === b) return "unchanged";
  return b === "fail" ? "regression" : "improvement";
}

function compareMetric(values: [a: number, b: number][]): ComparedMetric | null {
  const differences = values.map(([a, b]) => b - a);
  const meanA = meanOf(values.map(([a]) => a));
  const meanB = meanOf(values.map(([, b]) => b));
  const difference = meanOf(differences);
  if (meanA === null || meanB === null || difference === null) return null;
  return {
    cases: values.length,
    meanA,
    meanB,
    difference,
    signTest: signTest(differences),
    bootstrap: pairedBootstrap(differences),
  };
}

/** Exact and two-sided. Equal cases are left out. */
export function signTest(differences: number[]): SignTest {
  const wins = differences.filter((difference) => difference > SAME).length;
  const losses = differences.filter((difference) => difference < -SAME).length;
  const changed = wins + losses;
  if (changed === 0) return { wins, losses, p: 1 };
  // C(changed, i) and the sum of them up to the smaller side, as whole numbers: 2 ** -1100 would already be 0.
  let ways = 1n;
  let tail = 1n;
  for (let i = 1; i <= Math.min(wins, losses); i += 1) {
    ways = (ways * BigInt(changed - i + 1)) / BigInt(i);
    tail += ways;
  }
  // 2 * tail / 2 ** changed, with 1000 binary places.
  return { wins, losses, p: Math.min(1, Number((tail << 1000n) >> BigInt(changed - 1)) / 2 ** 1000) };
}

export function pairedBootstrap(differences: number[], random = seededRandom(SEED)): Bootstrap | null {
  const count = differences.length;
  const [first = 0] = differences;
  if (count < MIN_CASES || differences.every((one) => Math.abs(one - first) <= SAME)) return null;
  const sum = sumOf(differences);
  const means = new Float64Array(RESAMPLES);
  let asFar = 0;
  for (let round = 0; round < RESAMPLES; round += 1) {
    let drawn = 0;
    for (let i = 0; i < count; i += 1) drawn += differences[Math.floor(random() * count)] ?? 0;
    means[round] = drawn / count;
    // Centring every difference shifts the resampled sum by the whole sum. Sums that are equal on paper have to count as equal.
    if (Math.abs(drawn - sum) >= Math.abs(sum) - SAME) asFar += 1;
  }
  means.sort();
  return {
    low: percentile(means, 2.5) ?? 0,
    high: percentile(means, 97.5) ?? 0,
    p: (1 + asFar) / (RESAMPLES + 1),
  };
}

function isAgainstBaseline(grader: Grader): boolean {
  return grader.type === "llm-judge" && grader.mode === "pairwise" && grader.against === "baseline";
}

function judgedAgainstBaseline(run: StoredRun): Comparison["againstBaseline"] {
  return run.graders.flatMap((grader, graderIndex) => {
    if (!isAgainstBaseline(grader)) return [];
    // A win counts 1, a loss 0, and 0.5 says nothing.
    const leads = run.cases.flatMap((one) => {
      const score = meanScore(one, graderIndex);
      return score === null ? [] : [score - 0.5];
    });
    const test = signTest(leads);
    return [{ graderIndex, ...test, ties: leads.length - test.wins - test.losses }];
  });
}

function gateOf(a: StoredRun, b: StoredRun, cases: ComparedCase[], passRate: ComparedMetric | null): Gate {
  const noVerdict = [a, b]
    .filter(({ status }) => status !== "completed")
    .map(({ id, status, stopReason }) => `run ${id} is ${status}${stopReason === null ? "" : ` (${stopReason})`}`);
  if (a.gradersHash !== b.gradersHash) noVerdict.push("the graders of the two runs differ");
  if (cases.length === 0) noVerdict.push("no case could be paired");
  if (noVerdict.length > 0) return { exitCode: 3, reasons: noVerdict };

  const reasons = cases.filter((one) => one.class === "regression").map(({ caseId }) => `regression: ${caseId}`);
  // The test is two-sided: if a few cases fall a lot, the mean can fall while it is significant for a rise.
  if (
    passRate !== null &&
    passRate.difference < -SAME &&
    passRate.signTest.losses > passRate.signTest.wins &&
    passRate.signTest.p < SIGNIFICANT
  ) {
    const { meanA, meanB, signTest: test } = passRate;
    reasons.push(`the pass rate fell from ${meanA.toFixed(3)} to ${meanB.toFixed(3)} (p = ${test.p.toFixed(4)})`);
  }
  return { exitCode: reasons.length > 0 ? 1 : 0, reasons };
}
