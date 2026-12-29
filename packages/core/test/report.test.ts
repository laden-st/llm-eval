import assert from "node:assert/strict";
import { test } from "node:test";

import {
  compareReport,
  compareRuns,
  createRedactor,
  estimateReport,
  graderSchema,
  runReport,
  signTest,
  summarizeRun,
  targetSchema,
  toJson,
  toMarkdown,
  toTerminal,
} from "../src/index.ts";
import type { Report, StoredAttempt, StoredCase, StoredRun } from "../src/index.ts";
import { apiTarget, cliTarget } from "./helpers.ts";
import { KEY } from "./mcp-mock.ts";

const redact = createRedactor({ MY_PROVIDER: "correct horse battery" }, ["MY_PROVIDER"]);

const attempt = (fields: Partial<StoredAttempt> = {}): StoredAttempt => ({
  attemptIndex: 0,
  status: "ok",
  error: null,
  passed: true,
  outputText: "an answer",
  latencyMs: 10,
  usage: null,
  responseCacheHit: false,
  costNusd: 1_248_000,
  spentNusd: 624_000,
  isPeak: false,
  grades: [],
  judgeCalls: [],
  ...fields,
});

const failed = (outputText: string, fields: Partial<StoredAttempt> = {}) =>
  attempt({
    passed: false,
    outputText,
    grades: [{ graderIndex: 0, type: "contains", passed: false, score: null, details: {} }],
    ...fields,
  });

const caseOf = (caseId: string, ...attempts: StoredAttempt[]): StoredCase => ({
  caseId,
  caseHash: "same",
  attempts: attempts.map((one, attemptIndex) => Object.assign(one, { attemptIndex })),
});

const runOf = (cases: StoredCase[], fields: Partial<StoredRun> = {}): StoredRun => ({
  id: 1,
  suiteName: "mock",
  targetId: "flash",
  target: targetSchema.parse(apiTarget),
  graders: [graderSchema.parse({ type: "contains" })],
  gradersHash: "g",
  label: null,
  k: cases[0]?.attempts.length ?? 1,
  baselineRunId: null,
  startedAt: "2026-12-28T12:00:00.000Z",
  finishedAt: "2026-12-28T12:01:00.000Z",
  status: "completed",
  stopReason: null,
  cases,
  ...fields,
});

/** The rows of all tables of a report, by their first cell. */
const rowsOf = (report: Report) =>
  new Map(report.flatMap(({ table }) => (table?.rows ?? []).map((row) => [row[0], row.slice(1)] as const)));

/** What a reader of GitHub-flavoured Markdown takes for the cells of a row. */
function cellsOf(line: string): string[] {
  assert.match(line, /^\|.*\|$/);
  const cells = [""];
  for (const [part] of line.slice(1, -1).matchAll(/\\.|[^\\]/gsu)) {
    if (part === "|") cells.push("");
    else cells[cells.length - 1] += part;
  }
  return cells.map((cell) => cell.trim());
}

/** Every table: a head, a line of `---` and rows with as many cells. Returns the cells without the lines of `---`. */
function tablesOf(markdown: string): string[][][] {
  return markdown
    .split(/\n{2,}/)
    .filter((block) => block.startsWith("|"))
    .map((block) => {
      const rows = block.trimEnd().split("\n").map(cellsOf);
      const [head, dashes, ...body] = rows;
      assert.ok(head && dashes?.every((cell) => cell === "---"), block);
      for (const row of rows) assert.equal(row.length, head.length, block);
      return [head].concat(body);
    });
}

const HOSTILE = `\u001b[31mred\u001b[0m\r\u0007 | cell \\| <img src=x> [link](javascript:1) \n| new | row |\u009b2J\u202eabc ${KEY}`;
const hostileRun = () =>
  runOf(
    [
      caseOf(HOSTILE, failed(HOSTILE)),
      caseOf(
        "an error",
        attempt({ passed: false, status: "error", outputText: null, error: { code: "http_status", message: HOSTILE } }),
      ),
    ],
    { suiteName: HOSTILE, label: HOSTILE, id: 2 },
  );

test("the terminal report has no control characters and no secret from any place", () => {
  const run = hostileRun();
  const reports = [runReport(run, redact), compareReport(run, run, compareRuns(run, run))];
  for (const report of reports) {
    const text = toTerminal(report, redact);
    assert.doesNotMatch(text.replaceAll("\n", ""), /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u);
    assert.ok(!text.includes(KEY));
    assert.ok(text.includes(String.raw`\u001b[31mred\u001b[0m\r\u0007 | cell`), "it is shown and not dropped");
    assert.ok(text.includes(String.raw`\u009b2J\u202eabc [REDACTED]`));
  }
  const [own] = reports;
  assert.ok(own);
  // Title, suite, label, case, answer and error.
  assert.equal(toTerminal(own, redact).split("[31mred").length - 1, 6);
});

test("a key that is broken by a control character does not come together", () => {
  const broken = KEY.replace("secret", "sec\u0007ret");
  const report: Report = [{ title: broken, notes: [broken] }];
  for (const text of [toTerminal(report, redact), toMarkdown(report, redact), toJson(report, redact)]) {
    assert.ok(!text.includes(KEY) && text.includes("u0007ret"), text);
  }
});

test("a long answer is redacted before it is cut, and the cut is shown", () => {
  const text = `${"x".repeat(150)} ${KEY} ${"y".repeat(100)}`;
  const shown = toTerminal(runReport(runOf([caseOf("a", failed(text))]), redact), redact);
  assert.ok(!shown.includes("sk-"));
  assert.match(shown, /contains; the answer: x{150} \[REDACTED…/);
});

test("a Markdown cell stays one cell of one row, whatever is in it", () => {
  const run = hostileRun();
  const markdown = toMarkdown(runReport(run, redact), redact);
  assert.ok(!markdown.includes(KEY));
  assert.doesNotMatch(markdown.replaceAll("\n", ""), /[\p{Cc}\p{Bidi_Control}]/u);
  const [facts, failing] = tablesOf(markdown);
  assert.ok(facts && failing);
  assert.equal(failing.length, 3);
  const [id] = failing[1] ?? [];
  assert.equal(
    id,
    String.raw`\\u001b\[31mred\\u001b\[0m<br>\\u0007 \| cell \\\| &lt;img src=x&gt; \[link\](javascript:1) <br>\| new \| row \|\\u009b2J\\u202eabc \[REDACTED\]`,
  );
  const said = "@you a@b.com me@163.com #12 https://evil.example WWW.evil.example recall@5 C# @5";
  const [table] = tablesOf(toMarkdown([{ title: "t", table: { head: [said], rows: [] } }], redact));
  assert.equal(
    table?.[0]?.[0]?.replaceAll("&#8203;", "~"),
    String.raw`@~you a@~b.com me@~163.com \#~12 https:~//evil.example WWW~.evil.example recall@5 C\# @~5`,
  );
});

/** For the graders 2 to 4 of the next test. */
const scored = (score: number) => [
  { graderIndex: 1, type: "recall" as const, passed: null, score, details: {} },
  { graderIndex: 2, type: "ndcg" as const, passed: null, score: score / 2, details: {} },
  { graderIndex: 3, type: "recall" as const, passed: true, score, details: {} },
];

const call = (callOrder: "AB" | "BA", verdict: string) => ({
  graderIndex: 0,
  callOrder,
  status: "ok" as const,
  verdict,
  responseCacheHit: false,
  usage: null,
  costNusd: 1000,
  spentNusd: null,
  isPeak: true,
});

test("the numbers of a run: repeats, scores, judge, money and caches", () => {
  const graders = [
    { type: "contains" },
    { type: "recall", k: 5 },
    { type: "ndcg", k: 10 },
    { type: "recall", k: 5, min: 0.5 },
  ].map((one) => graderSchema.parse(one));
  const usage = { promptTokens: 100, promptCacheHitTokens: 40, completionTokens: 10 };
  const run = runOf(
    [
      caseOf("a", attempt({ grades: scored(1), usage }), attempt({ grades: scored(1), responseCacheHit: true })),
      caseOf(
        "b",
        attempt({ grades: scored(0.5), judgeCalls: [call("AB", "first"), call("BA", "second")] }),
        failed("no", { judgeCalls: [call("AB", "first"), call("BA", "first")] }),
      ),
    ],
    { graders, k: 2 },
  );
  const rows = rowsOf(runReport(run, redact));
  assert.deepEqual(rows.get("pass rate"), ["75.0 %"]);
  assert.deepEqual([rows.get("pass@2"), rows.get("pass^2")], [["100.0 %"], ["50.0 %"]]);
  assert.deepEqual(rows.get("cases: pass, flaky, fail"), ["1, 1, 0"]);
  assert.deepEqual([rows.get("recall@5, grader 2"), rows.get("ndcg@10")], [["0.7500"], ["0.3750"]]);
  assert.ok(rows.has("recall@5, grader 4") && !rows.has("recall@5"));
  assert.deepEqual(rows.get("totalCostUsd"), ["0.004996"]);
  assert.deepEqual(rows.get("totalSpentUsd"), ["0.002496 (calls without a known spending: 4)"]);
  assert.deepEqual(rows.get("costPerPass"), ["0.004996"]);
  assert.deepEqual([rows.get("promptCacheHitRate"), rows.get("responseCacheHitRate")], [["40.0 %"], ["25.0 %"]]);
  assert.deepEqual([rows.get("peakShare"), rows.get("judgeConsistency")], [["50.0 %"], ["50.0 %"]]);
  assert.deepEqual(rows.get("latency p50, p95, p99"), ["10 ms, 10 ms, 10 ms (answers: 3)"]);
  assert.deepEqual(rows.get("b"), ["flaky", "1 of 2", "contains; the answer: no"]);
});

test("what is not known is not shown as 0 or as free", () => {
  const unknown = { costNusd: null, spentNusd: null, isPeak: null };
  const target = targetSchema.parse(cliTarget);
  const rows = rowsOf(runReport(runOf([caseOf("a", attempt(unknown)), caseOf("b")], { target, k: 2 }), redact));
  assert.deepEqual(rows.get("totalCostUsd"), ["n/a (calls without a known cost: 1)"]);
  assert.deepEqual(rows.get("costPerPass"), ["n/a"]);
  assert.deepEqual(
    [rows.get("pass@2"), rows.get("judgeConsistency"), rows.get("peakShare")],
    [["n/a"], ["n/a"], ["n/a"]],
  );
  assert.deepEqual(rows.get("attempts: ungraded, never run"), ["0, 3"]);
  assert.deepEqual(rows.get("b"), ["no verdict", "0 of 0", "never run"]);

  const planned = { suiteName: "mock", target, cases: 1, k: 1, maxCostNusd: null, last: null };
  const estimate = { boundNusd: null, unpricedModels: ["some-model"], warnings: [] };
  const [section] = estimateReport({ ...planned, estimate });
  assert.ok(section);
  assert.deepEqual(rowsOf([section]).get("upper bound of the API requests, USD"), ["n/a"]);
  assert.ok(section.notes?.some((note) => note.includes("no price: some-model")));
  const last = { id: 7, spentNusd: 1_500_000_000, unpricedCalls: 2 };
  const known = { boundNusd: 2_000_000_001, unpricedModels: [], warnings: [] };
  const [capped] = estimateReport({ ...planned, maxCostNusd: 2_000_000_000, estimate: known, last });
  assert.ok(capped);
  const cappedRows = rowsOf([capped]);
  assert.deepEqual(cappedRows.get("upper bound of the API requests, USD"), ["2.000000001"]);
  assert.deepEqual(cappedRows.get("--max-cost, USD"), ["2.00"]);
  assert.match(cappedRows.get("last completed run, USD")?.[0] ?? "", /^1\.50 spent by run 7 .*: 2\)$/);
  assert.ok(capped.notes?.some((note) => note.includes("above --max-cost")));
  const unpriced = rowsOf(estimateReport({ ...planned, estimate, last: { ...last, spentNusd: 0 } }));
  assert.match(unpriced.get("last completed run, USD")?.[0] ?? "", /^n\/a spent by run 7 /);
  const { totalCostUsd, totalSpentUsd } = summarizeRun(runOf([caseOf("a", attempt(unknown))]));
  assert.deepEqual(
    [totalCostUsd, totalSpentUsd, summarizeRun(runOf([caseOf("a")], { k: 1 })).totalCostUsd],
    [null, null, 0],
  );
});

test("a comparison names p-values, changes, what was left out and how far to trust it", () => {
  const same = Array.from({ length: 9 }, (_, index) => caseOf(`same-${index}`, attempt()));
  const a = runOf([caseOf("worse", attempt()), caseOf("better", failed("no")), ...same, caseOf("gone", attempt())]);
  const b = runOf([caseOf("worse", failed("no")), caseOf("better", attempt()), ...same], { id: 2 });
  const report = compareReport(a, b, compareRuns(a, b));
  const rows = rowsOf(report);
  assert.deepEqual(
    report.map(({ title }) => title),
    [
      "Run 2 against run 1",
      "Gate: regression",
      "Paired difference, B - A",
      "Changed cases",
      "Cases that were left out",
    ],
  );
  const paired = report.find(({ title }) => title.startsWith("Paired"));
  const [cases, meanA, meanB, difference, rose, fell, p, interval, bootstrapP] = paired?.table?.rows[0]?.slice(1) ?? [];
  assert.deepEqual([cases, meanA, meanB, difference], ["11", "0.9091", "0.9091", "0.0000"]);
  assert.deepEqual([rose, fell, p, bootstrapP], ["1", "1", "1.0000", "1.0000"]);
  assert.match(interval ?? "", /^-0\.\d{4} to \+0\.\d{4}$/);
  assert.deepEqual(rows.get("worse"), ["regression", "pass", "fail", "100.0 %", "0.0 %", "-1.0000"]);
  assert.deepEqual(rows.get("better"), ["improvement", "fail", "pass", "0.0 %", "100.0 %", "+1.0000"]);
  assert.deepEqual(rows.get("gone"), ["missing in run 2"]);
  assert.ok(!rows.has("same-0"));
  const notes = report.flatMap((section) => section.notes ?? []).join("\n");
  assert.match(notes, /another pass rate: 2 of 11\. The sign test needs at least 6/);
  assert.match(notes, /left out: 1\b/);
  assert.match(notes, /unchanged: 9/);
  assert.match(notes, /k is 1\. .* use at least 3/);
  assert.match(notes, /not corrected/);
  // The number in the note is that of the test itself.
  assert.ok(signTest(Array<number>(5).fill(1)).p >= 0.05 && signTest(Array<number>(6).fill(1)).p < 0.05);
  tablesOf(toMarkdown(report, redact));

  const other = { ...b, gradersHash: "other", status: "incomplete" as const, stopReason: "budget" as const, k: 3 };
  const without = compareReport(a, other, compareRuns(a, other));
  assert.ok(without.some(({ title }) => title === "Gate: no verdict"));
  assert.match(toTerminal(without, redact), /\* run 2 is incomplete \(budget\)\n\* the graders of the two runs differ/);
  assert.ok(rowsOf(without).has("pass@1") && !rowsOf(without).has("pass@3"), "the smaller k for both");
  assert.match(toTerminal(without, redact), /\* The runs have a different k/);
  assert.doesNotMatch(notes, /different k/);
});

const judged = (score: number) => [{ graderIndex: 0, type: "llm-judge" as const, passed: null, score, details: {} }];

test("one failed case in thousands is not rounded away, and a long id does not widen the other lines", () => {
  const passed = Array.from({ length: 2999 }, (_, index) => caseOf(`c${index}`, attempt()));
  const long = "x".repeat(3000);
  const report = runReport(runOf([...passed, caseOf(long, failed("no")), caseOf("short", failed("no"))]), redact);
  assert.deepEqual(rowsOf(report).get("pass rate"), ["99.9 %"]);
  assert.deepEqual(rowsOf(runReport(runOf([...passed, caseOf("a", failed("no"))]), redact)).get("pass rate"), [
    "> 99.9 %",
  ]);
  const lost = Array.from({ length: 2999 }, (_, index) => caseOf(`c${index}`, failed("no")));
  assert.deepEqual(rowsOf(runReport(runOf([...lost, caseOf("a", attempt())]), redact)).get("pass rate"), ["< 0.1 %"]);
  const line = toTerminal(report, redact)
    .split("\n")
    .find((one) => one.startsWith("short"));
  assert.ok(line !== undefined && line.length < 200 && toTerminal(report, redact).includes(long));
});

test("few cases have no bootstrap, and the judge against the baseline has its own table", () => {
  const judge = { baseUrl: "https://example.com", apiKeyEnv: "K", model: "m", maxTokens: 1 };
  const graders = [graderSchema.parse({ type: "llm-judge", mode: "pairwise", against: "baseline", judge })];
  const a = runOf([caseOf("x", attempt()), caseOf("y", attempt())], { graders });
  const cases = [caseOf("x", attempt({ grades: judged(1) })), caseOf("y", attempt({ grades: judged(0.5) }))];
  const b = runOf(cases, { graders, id: 2, baselineRunId: 1 });
  const report = compareReport(a, b, compareRuns(a, b));
  const paired = report.find(({ title }) => title.startsWith("Paired"));
  assert.deepEqual(paired?.table?.rows[0]?.slice(-2), ["n/a", "n/a"]);
  assert.ok(paired?.notes?.some((note) => note.startsWith("No bootstrap")));
  const table = report.find(({ title }) => title.startsWith("What the judge says"));
  assert.deepEqual(table?.table?.rows, [["llm-judge (against baseline)", "1", "0", "1", "1.0000"]]);
});

test("JSON has null for what is no number, no raw control character and no secret", () => {
  const value = { a: Number.NaN, b: [Number.POSITIVE_INFINITY, null], [KEY]: `${HOSTILE} correct horse battery` };
  const json = toJson(value, redact);
  assert.doesNotMatch(json.replaceAll("\n", ""), /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u);
  assert.deepEqual(JSON.parse(json), {
    a: null,
    b: [null, null],
    "[REDACTED]": `${HOSTILE.replace(KEY, "[REDACTED]")} [REDACTED]`,
  });
});
