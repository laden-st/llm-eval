import assert from "node:assert/strict";
import { test } from "node:test";

import {
  compareRuns,
  graderSchema,
  pairedBootstrap,
  passAtK,
  passHatK,
  percentile,
  seededRandom,
  signTest,
  summarizeRun,
  targetSchema,
} from "../src/index.ts";
import type { StoredAttempt, StoredCase, StoredJudgeCall, StoredRun } from "../src/index.ts";
import { cliTarget } from "./helpers.ts";

const near = (actual: number | null | undefined, expected: number, message?: string) =>
  assert.ok(Math.abs((actual ?? Number.NaN) - expected) < 1e-6, `${message ?? ""} ${actual} is not ${expected}`);

const attempt = (fields: Partial<StoredAttempt> = {}): StoredAttempt => ({
  attemptIndex: 0,
  status: "ok",
  error: null,
  passed: true,
  outputText: "a",
  latencyMs: 10,
  usage: null,
  responseCacheHit: false,
  costNusd: 100,
  spentNusd: 50,
  isPeak: false,
  grades: [],
  judgeCalls: [],
  ...fields,
});

const judgeCall = (fields: Partial<StoredJudgeCall>): StoredJudgeCall => ({
  graderIndex: 0,
  callOrder: "single",
  status: "ok",
  verdict: "yes",
  responseCacheHit: false,
  usage: null,
  costNusd: 0,
  spentNusd: 0,
  isPeak: false,
  ...fields,
});

/** `+` is an attempt that passed, `-` one that did not, `?` an ungraded one. */
const caseOf = (caseId: string, marks: string, fields: Partial<StoredCase> = {}): StoredCase => ({
  caseId,
  caseHash: `hash of ${caseId}`,
  attempts: [...marks].map((mark, attemptIndex) =>
    attempt({
      attemptIndex,
      passed: mark === "?" ? null : mark === "+",
      status: mark === "?" ? "ungraded" : "ok",
    }),
  ),
  ...fields,
});

const run = (cases: StoredCase[], fields: Partial<StoredRun> = {}): StoredRun => ({
  id: 1,
  suiteName: "s",
  targetId: "t",
  target: targetSchema.parse({ ...cliTarget, id: "t" }),
  label: null,
  startedAt: "2026-12-28T12:00:00.000Z",
  finishedAt: "2026-12-28T12:01:00.000Z",
  graders: [graderSchema.parse({ type: "exact" })],
  gradersHash: "g",
  k: cases[0]?.attempts.length ?? 1,
  baselineRunId: null,
  status: "completed",
  stopReason: null,
  cases,
  ...fields,
});

/** Runs with one attempt for each case. */
const [before, after] = [
  (marks: string, fields?: Partial<StoredRun>) => run(marksToCases(marks), { id: 1, ...fields }),
  (marks: string, fields?: Partial<StoredRun>) => run(marksToCases(marks), { id: 2, ...fields }),
];
function marksToCases(marks: string): StoredCase[] {
  return [...marks].map((mark, index) => caseOf(`c${index}`, mark));
}

const upTo = (count: number) => Array.from({ length: count }, (_, index) => index + 1);

const signs = (wins: number, losses: number) =>
  signTest([...Array<number>(wins).fill(0.5), ...Array<number>(losses).fill(-1), 0, 1e-12]);

const gateFor = (a: StoredRun, b: StoredRun) => compareRuns(a, b).gate;

const drift = (count: number, marks: [string, string]) => {
  const ids = Array.from({ length: 12 }, (_, index) => `c${index}`);
  return compareRuns(
    run(ids.map((id) => caseOf(id, marks[0]))),
    run(
      ids.map((id, index) => caseOf(id, index < count ? marks[1] : marks[0])),
      { id: 2 },
    ),
  ).gate;
};

/** 17 cases with 10 attempts, of which `many` pass in the first 14 cases and `few` in the last 3. */
const uneven = (many: number, few: number) =>
  Array.from({ length: 17 }, (_, index) => caseOf(`c${index}`, "+".repeat(index < 14 ? many : few).padEnd(10, "-")));

/** A case whose attempts have these scores of the grader with the index 1. */
const scored = (caseId: string, scores: (number | null)[]) =>
  caseOf(caseId, "", {
    attempts: scores.map((score, attemptIndex) =>
      attempt({ attemptIndex, grades: [{ graderIndex: 1, type: "recall", passed: null, score, details: {} }] }),
    ),
  });

test("the generator gives the same numbers for a seed, today and in every later version", () => {
  const random = seededRandom(1);
  assert.deepEqual([random(), random(), random()], [0.6270739405881613, 0.002735721180215478, 0.5274470399599522]);
  assert.notEqual(seededRandom(2)(), seededRandom(1)());
  const many = Array.from({ length: 100_000 }, seededRandom(7));
  assert.ok(many.every((value) => value >= 0 && value < 1));
  assert.ok(Math.abs(many.reduce((sum, value) => sum + value, 0) / many.length - 0.5) < 0.005);
});

test("pass@k and pass^k match the examples, are unbiased, and are null for k > n", () => {
  near(passAtK(5, 3, 1), 0.6);
  near(passAtK(5, 3, 3), 1);
  near(passHatK(5, 3, 3), 0.1);
  assert.deepEqual([passAtK(2, 2, 3), passHatK(2, 2, 3)], [null, null]);
  assert.deepEqual([passAtK(3, 0, 3), passHatK(3, 0, 3), passHatK(100, 100, 100)], [0, 0, 1]);

  // The expected value over all results of 5 attempts with the true pass rate 0.7.
  const choose = [1, 5, 10, 10, 5, 1];
  const expected = choose.reduce(
    (sum, ways, c) => sum + ways * 0.7 ** c * 0.3 ** (5 - c) * (passHatK(5, c, 3) ?? 0),
    0,
  );
  near(expected, 0.343);
});

test("a suite has the mean over its cases, and null if one case has too few attempts", () => {
  const summary = summarizeRun(run([caseOf("a", "+++"), caseOf("b", "+--"), caseOf("c", "---")]), 2);
  assert.deepEqual(summary.verdicts, { pass: 1, fail: 1, flaky: 1 });
  near(summary.passRate, (1 + 1 / 3 + 0) / 3);
  near(summary.passAtK, (1 + 2 / 3 + 0) / 3);
  near(summary.passHatK, 1 / 3);

  const short = summarizeRun(run([caseOf("a", "+++"), caseOf("b", "++?"), caseOf("c", "??"), caseOf("d", "")]));
  assert.deepEqual([short.passAtK, short.passHatK], [null, null]);
  assert.deepEqual([short.ungradedAttempts, short.missingAttempts], [3, 4]);
  assert.deepEqual(
    short.cases.map(({ attempts, verdict, passRate }) => [attempts, verdict, passRate]),
    [
      [3, "pass", 1],
      [2, "pass", 1],
      [0, null, null],
      [0, null, null],
    ],
  );
  assert.equal(short.passRate, 1);
  assert.throws(() => summarizeRun(run([caseOf("a", "+")]), 0), RangeError);
});

test("percentiles use the nearest rank: p95 is the maximum below 20 answers, p99 below 100", () => {
  assert.deepEqual(
    [1, 2, 19, 20, 40, 99, 100].map((count) => [50, 95, 99].map((percent) => percentile(upTo(count), percent))),
    [
      [1, 1, 1],
      [1, 2, 2],
      [10, 19, 19],
      [10, 19, 20],
      [20, 38, 40],
      [50, 95, 99],
      [50, 95, 99],
    ],
  );
  assert.equal(percentile([], 50), null);
});

test("latency counts only answers that were made in this run", () => {
  const attempts = [
    attempt({ latencyMs: 30 }),
    attempt({ latencyMs: 10 }),
    attempt({ latencyMs: 1, responseCacheHit: true }),
    attempt({ status: "error", passed: false, latencyMs: null, outputText: null }),
  ];
  const { latencyMs, responseCacheHitRate } = summarizeRun(run([caseOf("a", "", { attempts })]));
  assert.deepEqual(latencyMs, { answers: 2, p50: 10, p95: 30, p99: 30 });
  near(responseCacheHitRate, 1 / 3);
});

test("cost, spending, cache hits, peak share and consistency count answers and judge calls", () => {
  const usage = { promptTokens: 100, promptCacheHitTokens: 40, completionTokens: 1 };
  const pair = (graderIndex: number, ab: string | null, ba: string | null) => [
    judgeCall({ graderIndex, callOrder: "AB", verdict: ab, costNusd: 1000, spentNusd: 500, isPeak: true, usage }),
    judgeCall({ graderIndex, callOrder: "BA", verdict: ba, costNusd: 1000, spentNusd: 500, isPeak: null }),
  ];
  const cases = [
    caseOf("a", "", {
      attempts: [attempt({ costNusd: 5000, spentNusd: 0, usage: { ...usage, promptCacheHitTokens: 999 } })],
    }),
    caseOf("b", "", {
      attempts: [
        attempt({
          costNusd: 1000,
          judgeCalls: [...pair(0, "first", "second"), ...pair(1, "first", "first"), ...pair(2, "tie", null)],
        }),
      ],
    }),
  ];
  const summary = summarizeRun(run(cases));
  near((summary.totalCostUsd ?? Number.NaN) * 1e9, 12_000);
  near((summary.totalSpentUsd ?? Number.NaN) * 1e9, 3050);
  near((summary.costPerPass ?? 0) * 1e9, 6000);
  assert.equal(summary.callsWithoutCost, 0);
  near(summary.promptCacheHitRate, (100 + 3 * 40) / 400);
  near(summary.peakShare, 3 / 5);
  near(summary.judgeConsistency, 1 / 2, "the pair without its second verdict is no pair");
});

test("what is not known is null: cost without a price, cost per pass without a pass, rates without data", () => {
  const unpriced = attempt({ costNusd: null, spentNusd: null, isPeak: null });
  const summary = summarizeRun(run([caseOf("a", "+"), caseOf("b", "", { attempts: [unpriced] })]));
  assert.deepEqual([summary.costPerPass, summary.callsWithoutCost, summary.callsWithoutSpent], [null, 1, 1]);
  near((summary.totalCostUsd ?? Number.NaN) * 1e9, 100);
  const failed = summarizeRun(run([caseOf("a", "-")]));
  assert.deepEqual([failed.costPerPass, failed.promptCacheHitRate, failed.judgeConsistency], [null, null, null]);
});

test("the sign test matches the examples, and does not underflow", () => {
  assert.deepEqual([signs(1, 7).p, signs(0, 5).p, signs(0, 6).p], [0.0703125, 0.0625, 0.03125]);
  assert.deepEqual(signs(7, 1), { ...signs(1, 7), wins: 7, losses: 1 });
  assert.equal(signs(0, 0).p, 1);
  assert.deepEqual(signTest([]), { wins: 0, losses: 0, p: 1 });
  assert.deepEqual(signTest([0, 0]), { wins: 0, losses: 0, p: 1 });
  assert.equal(signs(3, 3).p, 1);
  // 2 ** -4000 is 0 in a number of JavaScript. By the normal approximation, p is about 0.0016.
  const large = signs(1900, 2100).p;
  assert.ok(large > 0.0014 && large < 0.0018, String(large));
});

test("the bootstrap gives null for few cases and for equal differences, also if they are equal only on paper", () => {
  assert.equal(pairedBootstrap([-1, 0, 1]), null);
  assert.equal(pairedBootstrap([-1, 0, 0, 0, 0, 0, 0, 0, 0]), null);
  assert.equal(pairedBootstrap(Array<number>(24).fill(0)), null);
  const [third, other] = [2 / 3 - 1 / 3, 1 - 2 / 3];
  assert.notEqual(third, other);
  assert.equal(pairedBootstrap([...Array<number>(6).fill(third), ...Array<number>(6).fill(other)]), null);
});

test("the bootstrap is repeatable, and right for a case that can be computed", () => {
  // One of 10 cases fell. The resampled mean is -X / 10 with X from B(10, 0.1), so P(X = 0) = 0.3487 and P(X >= 5) = 0.0016.
  const one = [-1, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const result = pairedBootstrap(one);
  assert.deepEqual(result, pairedBootstrap(one));
  assert.deepEqual([result?.low, result?.high], [-0.3, 0]);
  // |X - 1| >= 1, that is, everything except X = 1: 1 - 0.3874.
  assert.ok(Math.abs((result?.p ?? 0) - 0.6126) < 0.015, String(result?.p));

  // The other way round: P(X <= 2) = 0.9298 and P(X <= 3) = 0.9872, so the upper end is at 3.
  const rise = pairedBootstrap([1, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual([rise?.low, rise?.high], [0, 0.3]);

  // No resample is as far away. The p-value is then 1 / (B + 1) and not 0.
  const clear = pairedBootstrap([...Array<number>(20).fill(-1), 0, 0, 0, 0]);
  assert.ok(clear && clear.high < 0);
  assert.equal(clear.p, 1 / 10_001);
  // The same resamples in another unit, where the sums are not exact any more.
  const whole = [3, -1, 2, 2, -3, 1, 1, 0, 2, -1, 3, 1];
  assert.equal(pairedBootstrap(whole.map((value) => value / 10))?.p, pairedBootstrap(whole)?.p);
  // A difference of exactly 0 is as far away as every resample.
  assert.equal(pairedBootstrap([1, -1, 1, -1, 1, -1, 1, -1, 1, -1])?.p, 1);
});

test("cases are classified, and the flaky ones are sorted by their change, the worst first", () => {
  const a = run([
    caseOf("same", "+++"),
    caseOf("up", "---"),
    caseOf("better", "+--"),
    caseOf("down", "+++"),
    caseOf("little", "+++"),
    caseOf("much", "+++"),
  ]);
  const b = run(
    [
      caseOf("much", "+--"),
      caseOf("little", "++-"),
      caseOf("down", "---"),
      caseOf("better", "+++"),
      caseOf("up", "+++"),
      caseOf("same", "+++"),
    ],
    { id: 2 },
  );
  const { cases, gate } = compareRuns(a, b);
  assert.deepEqual(
    cases.map(({ caseId, class: kind }) => `${kind} ${caseId}`),
    ["regression down", "flaky much", "flaky little", "flaky better", "improvement up", "unchanged same"],
  );
  assert.deepEqual(gate, { exitCode: 1, reasons: ["regression: down"] });
});

test("only cases with a graded attempt in both runs and the same hash are paired, and the others are named", () => {
  const a = run([caseOf("ok", "+"), caseOf("gone", "+"), caseOf("changed", "+"), caseOf("a?", "?"), caseOf("b?", "+")]);
  const b = run(
    [
      caseOf("ok", "+"),
      caseOf("changed", "-", { caseHash: "x" }),
      caseOf("a?", "+"),
      caseOf("b?", "??"),
      caseOf("new", "-"),
    ],
    { id: 2 },
  );
  const { cases, excluded, gate, passRate } = compareRuns(a, b);
  assert.deepEqual(
    cases.map(({ caseId }) => caseId),
    ["ok"],
  );
  assert.deepEqual(excluded, [
    { caseId: "gone", reason: "missing in run 2" },
    { caseId: "changed", reason: "its input or expectation has changed" },
    { caseId: "a?", reason: "no graded attempt in run 1" },
    { caseId: "b?", reason: "no graded attempt in run 2" },
    { caseId: "new", reason: "missing in run 1" },
  ]);
  assert.equal(passRate?.cases, 1);
  assert.equal(gate.exitCode, 0, "missing and changed cases do not fail the gate");
});

test("the gate gives no verdict for other graders, for no pairs and for an incomplete run, whatever else is there", () => {
  assert.deepEqual(gateFor(before("+"), after("-")), { exitCode: 1, reasons: ["regression: c0"] });
  assert.deepEqual(gateFor(before("+"), after("-", { gradersHash: "other" })), {
    exitCode: 3,
    reasons: ["the graders of the two runs differ"],
  });
  const ungraded = after("-+", { status: "incomplete", stopReason: "ungraded" });
  assert.deepEqual(gateFor(before("++"), ungraded), { exitCode: 3, reasons: ["run 2 is incomplete (ungraded)"] });
  assert.equal(gateFor(before("+", { status: "running" }), after("-")).exitCode, 3);
  const nothing = compareRuns(before("+"), run([caseOf("x", "-")], { id: 2 }));
  assert.deepEqual(nothing.gate, { exitCode: 3, reasons: ["no case could be paired"] });
  assert.equal(nothing.passRate, null);
});

test("the gate finds a drift from pass to flaky from 6 cases on, and no fall is no failure", () => {
  assert.equal(drift(5, ["+++", "++-"]).exitCode, 0);
  const six = drift(6, ["+++", "++-"]);
  assert.equal(six.exitCode, 1);
  assert.deepEqual(six.reasons, ["the pass rate fell from 1.000 to 0.833 (p = 0.0313)"]);
  assert.equal(drift(6, ["++-", "+++"]).exitCode, 0, "a rise is as significant, but no regression");
});

test("a mean that fell is no regression if significantly more cases rose than fell", () => {
  // Of 10 attempts, 14 cases go from 4 to 5 that pass, and 3 cases from 9 to 1.
  const { cases, passRate, gate } = compareRuns(run(uneven(4, 9)), run(uneven(5, 1), { id: 2 }));
  assert.ok(cases.every((one) => one.class === "flaky"));
  near(passRate?.difference, (14 * 0.1 - 3 * 0.8) / 17);
  assert.deepEqual([passRate?.signTest.wins, passRate?.signTest.losses], [14, 3]);
  near(passRate?.signTest.p, 0.012726);
  assert.deepEqual(gate, { exitCode: 0, reasons: [] });
});

test("scores are compared over the cases that have one in both runs, and not between different graders", () => {
  const graders = [graderSchema.parse({ type: "exact" }), graderSchema.parse({ type: "recall", k: 5 })];
  const a = run([scored("x", [0.1, 0.2, 0.3]), scored("y", [1]), scored("z", [null])], { graders });
  const b = run([scored("x", [0.3, 0.2, 0.1]), scored("y", [0.5]), scored("z", [1])], { graders, id: 2 });
  const [recall, ...others] = compareRuns(a, b).scores;
  assert.deepEqual(others, []);
  assert.deepEqual([recall?.graderIndex, recall?.type, recall?.cases], [1, "recall", 2]);
  near(recall?.difference, -0.25);
  assert.deepEqual(recall?.signTest, { wins: 0, losses: 1, p: 1 }, "the same scores in another order are no change");
  near(summarizeRun(a).scores[0]?.mean, 0.6);
  assert.deepEqual(compareRuns(a, { ...b, gradersHash: "other" }).scores, []);
});

test("wins and losses against the baseline have their own sign test, and only if A was the baseline", () => {
  const judge = { baseUrl: "https://example.com", apiKeyEnv: "K", model: "m", maxTokens: 1 };
  const graders = [
    graderSchema.parse({ type: "exact" }),
    graderSchema.parse({ type: "llm-judge", mode: "pairwise", against: "baseline", judge }),
  ];
  const ids = ["a", "b", "c", "d", "e", "f"];
  const cases = [...ids.map((id) => scored(id, [0, 0.5])), scored("g", [0, 1]), scored("h", [null])];
  const a = run(
    [...ids, "g", "h"].map((id) => caseOf(id, "++")),
    { graders },
  );
  const b = run(cases, { graders, id: 2, baselineRunId: 1 });
  const { againstBaseline, scores, gate } = compareRuns(a, b);
  assert.deepEqual(againstBaseline, [
    { graderIndex: 1, wins: 0, losses: 6, ties: 1, p: signTest([-1, -1, -1, -1, -1, -1]).p },
  ]);
  assert.deepEqual(scores, []);
  assert.equal(gate.exitCode, 0, "a significant loss there does not fail the gate");
  assert.deepEqual(compareRuns(a, { ...b, baselineRunId: 7 }).againstBaseline, []);
});
