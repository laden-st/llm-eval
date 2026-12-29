import type { Grader, Target } from "../contracts.ts";
import type { FinishedRun, StoredCase, StoredRun } from "../db/runs.ts";
import type { Estimate } from "../pricing/estimate.ts";
import type { Redact } from "../redact.ts";
import { summarizeCase, summarizeRun } from "../stats/aggregate.ts";
import type { RunSummary } from "../stats/aggregate.ts";
import type { ComparedMetric, Comparison } from "../stats/compare.ts";

/**
 * What a report says, without its form. Texts in it can come from a dataset, a model or a program: `toTerminal()` and
 * `toMarkdown()` redact and escape every one of them, so nothing has to be escaped here.
 */
export interface ReportSection {
  title: string;
  table?: { head: string[]; rows: string[][] };
  notes?: string[];
}

export type Report = ReportSection[];

const UNKNOWN = "n/a";
/** Of an answer or an error in a table. All of it is in the JSON export. */
const MAX_QUOTE = 160;
/** With fewer changed cases, the sign test cannot give a p-value below 0.05. */
const MIN_CHANGED = 6;

export interface EstimatedRun {
  suiteName: string;
  target: Target;
  cases: number;
  k: number;
  maxCostNusd: number | null;
  estimate: Estimate;
  last: FinishedRun | null;
}

export function estimateReport(planned: EstimatedRun): Report {
  const { suiteName, target, cases, k, maxCostNusd, estimate, last } = planned;
  const { boundNusd, unpricedModels } = estimate;
  const notes = ["The upper bound counts every token at the peak price, the longest answers and all retries."];
  if (boundNusd === null) notes.push(`No bound, because these models have no price: ${unpricedModels.join(", ")}`);
  if (target.type !== "openai-compat") notes.push("What a program or an MCP server spends by itself is not known.");
  if (maxCostNusd !== null && boundNusd !== null && boundNusd > maxCostNusd) {
    notes.push("The upper bound is above --max-cost, so the run can stop before its end.");
  }
  // Nothing but unknown amounts add up to 0, which would look free.
  const spent = last === null || (last.spentNusd === 0 && last.unpricedCalls > 0) ? null : last.spentNusd / 1e9;
  const spentBefore =
    last === null ? "there is none" : `${usd(spent)} spent by run ${last.id}${missing(last.unpricedCalls, "spending")}`;
  const rows = [
    ["target", nameOf(target)],
    ["cases", String(cases)],
    ["attempts per case (k)", String(k)],
    ["upper bound of the API requests, USD", usd(boundNusd === null ? null : boundNusd / 1e9)],
    ...(maxCostNusd === null ? [] : [["--max-cost, USD", usd(maxCostNusd / 1e9)]]),
    ["last completed run, USD", spentBefore],
  ];
  return [{ title: `Estimate for ${suiteName}`, table: { head: ["", "Value"], rows }, notes }];
}

export function runReport(run: StoredRun, redact: Redact): Report {
  const report: Report = [
    {
      title: `Run ${run.id}: ${run.suiteName}`,
      table: { head: ["", "Value"], rows: [...factsOf(run), ...metricsOf(run, summarizeRun(run))] },
      notes: incompleteNotes([run]),
    },
  ];
  const failing = run.cases.flatMap((one) => {
    const { verdict, passed, attempts } = summarizeCase(one);
    if (verdict === "pass") return [];
    return [[one.caseId, verdict ?? "no verdict", `${passed} of ${attempts}`, reasonOf(one, redact)]];
  });
  if (failing.length > 0) {
    report.push({
      title: "Cases that did not pass",
      table: { head: ["Case", "Verdict", "Passed", "First attempt that did not pass"], rows: failing },
    });
  }
  return report;
}

const GATE_WORDS = { 0: "no regression found", 1: "regression", 3: "no verdict" };

export function compareReport(a: StoredRun, b: StoredRun, comparison: Comparison): Report {
  const { cases, excluded, gate, passRate, scores, againstBaseline } = comparison;
  // The same k for both: pass@3 of one and pass@5 of the other say different things.
  const k = Math.min(a.k, b.k);
  const before = new Map([...factsOf(a), ...metricsOf(a, summarizeRun(a, k))]);
  const after = new Map([...factsOf(b), ...metricsOf(b, summarizeRun(b, k))]);
  const names = [...new Set([...before.keys(), ...after.keys()])];
  const metrics = [
    ...(passRate === null ? [] : [metricRow("pass rate", passRate)]),
    ...scores.map((metric) => metricRow(graderName(b.graders, metric.graderIndex), metric)),
  ];
  const changed = cases.filter((one) => one.class !== "unchanged");
  const count = (name: string) => cases.filter((one) => one.class === name).length;

  const report: Report = [
    {
      title: `Run ${b.id} against run ${a.id}`,
      table: {
        head: ["", `A: run ${a.id}`, `B: run ${b.id}`],
        rows: names.map((name) => [name, before.get(name) ?? UNKNOWN, after.get(name) ?? UNKNOWN]),
      },
      notes: [
        ...incompleteNotes([a, b]),
        ...(a.k === b.k ? [] : ["The runs have a different k, so their costs are for a different number of attempts."]),
      ],
    },
    { title: `Gate: ${GATE_WORDS[gate.exitCode]}`, notes: gate.reasons },
    {
      title: "Paired difference, B - A",
      ...(metrics.length > 0 && {
        table: {
          head: ["Metric", "Cases", "A", "B", "B - A", "Rose", "Fell", "p (sign)", "95 % interval", "p (bootstrap)"],
          rows: metrics,
        },
      }),
      notes: sensitivityNotes(comparison, k),
    },
    {
      title: "Changed cases",
      ...(changed.length > 0 && {
        table: {
          head: ["Case", "Class", "A", "B", "Pass rate A", "Pass rate B", "B - A"],
          rows: changed.map((one) => [
            one.caseId,
            one.class,
            one.verdictA,
            one.verdictB,
            percent(one.passRateA),
            percent(one.passRateB),
            signed(one.difference),
          ]),
        },
      }),
      notes: [
        `Regressions: ${count("regression")}, flaky: ${count("flaky")}, improvements: ${count("improvement")}, unchanged: ${count("unchanged")}`,
      ],
    },
  ];
  if (excluded.length > 0) {
    report.push({
      title: "Cases that were left out",
      table: { head: ["Case", "Reason"], rows: excluded.map(({ caseId, reason }) => [caseId, reason]) },
    });
  }
  if (againstBaseline.length > 0) {
    report.push({
      title: "What the judge says about B against A",
      table: {
        head: ["Grader", "B is better", "A is better", "Neither", "p (sign)"],
        rows: againstBaseline.map(({ graderIndex, wins, losses, ties, p }) => [
          graderName(b.graders, graderIndex),
          String(wins),
          String(losses),
          String(ties),
          pValue(p),
        ]),
      },
      notes: ["Counted in cases. It has no influence on the gate."],
    });
  }
  return report;
}

function factsOf(run: StoredRun): [string, string][] {
  return [
    ["suite", run.suiteName],
    ["target", nameOf(run.target)],
    ["label", run.label ?? "none"],
    ["started", run.startedAt],
    ["status", run.stopReason === null ? run.status : `${run.status} (${run.stopReason})`],
    ["baseline", run.baselineRunId === null ? "none" : `run ${run.baselineRunId}`],
    ["cases", String(run.cases.length)],
    ["attempts per case (k)", String(run.k)],
  ];
}

/** Names as in docs/METHODOLOGY.md. */
function metricsOf(run: StoredRun, summary: RunSummary): [string, string][] {
  const { verdicts, latencyMs, k } = summary;
  const total = (amount: number | null, unknown: number, what: string) => usd(amount) + missing(unknown, what);
  const latency = [latencyMs.p50, latencyMs.p95, latencyMs.p99].map(milliseconds).join(", ");
  return [
    ["pass rate", percent(summary.passRate)],
    [`pass@${k}`, percent(summary.passAtK)],
    [`pass^${k}`, percent(summary.passHatK)],
    ["cases: pass, flaky, fail", `${verdicts.pass}, ${verdicts.flaky}, ${verdicts.fail}`],
    ["attempts: ungraded, never run", `${summary.ungradedAttempts}, ${summary.missingAttempts}`],
    ...summary.scores.map(({ graderIndex, mean, cases }): [string, string] => [
      graderName(run.graders, graderIndex),
      mean.toFixed(4) + (cases < run.cases.length ? ` (${cases} of ${run.cases.length} cases)` : ""),
    ]),
    ["totalCostUsd", total(summary.totalCostUsd, summary.callsWithoutCost, "cost")],
    ["totalSpentUsd", total(summary.totalSpentUsd, summary.callsWithoutSpent, "spending")],
    ["costPerPass", usd(summary.costPerPass)],
    ["promptCacheHitRate", percent(summary.promptCacheHitRate)],
    ["responseCacheHitRate", percent(summary.responseCacheHitRate)],
    ["peakShare", percent(summary.peakShare)],
    ["judgeConsistency", percent(summary.judgeConsistency)],
    ["latency p50, p95, p99", latencyMs.answers === 0 ? UNKNOWN : `${latency} (answers: ${latencyMs.answers})`],
  ];
}

function metricRow(name: string, metric: ComparedMetric): string[] {
  const { cases, meanA, meanB, difference, signTest, bootstrap } = metric;
  return [
    name,
    String(cases),
    meanA.toFixed(4),
    meanB.toFixed(4),
    signed(difference),
    String(signTest.wins),
    String(signTest.losses),
    pValue(signTest.p),
    bootstrap === null ? UNKNOWN : `${signed(bootstrap.low)} to ${signed(bootstrap.high)}`,
    bootstrap === null ? UNKNOWN : pValue(bootstrap.p),
  ];
}

/** How far to trust the numbers, see docs/METHODOLOGY.md. */
function sensitivityNotes({ passRate, excluded }: Comparison, k: number): string[] {
  const notes: string[] = [];
  if (passRate !== null) {
    const { wins, losses } = passRate.signTest;
    notes.push(
      `Paired cases with another pass rate: ${wins + losses} of ${passRate.cases}. ` +
        `The sign test needs at least ${MIN_CHANGED}, all in the same direction, for p < 0.05.`,
    );
    if (passRate.bootstrap === null) {
      notes.push("No bootstrap for the pass rate: it needs at least 10 cases, and not the same change in all of them.");
    }
  }
  if (excluded.length > 0) notes.push(`Cases that were left out: ${excluded.length}. They are named below.`);
  notes.push(
    '"Not significant" does not mean "no change": with few cases, only large changes are found.',
    "The p-values are not corrected for testing several metrics. The pass rate is the main result.",
  );
  if (k < 3) notes.push(`k is ${k}. For a model that does not always answer the same, use at least 3.`);
  return notes;
}

function incompleteNotes(runs: StoredRun[]): string[] {
  return runs
    .filter(({ status }) => status !== "completed")
    .map(({ id, status }) => `Run ${id} is ${status}: its numbers are those of the attempts that were made.`);
}

/** Why the first attempt of a case that did not pass did not. */
function reasonOf({ attempts }: StoredCase, redact: Redact): string {
  const attempt = attempts.find(({ passed }) => passed !== true);
  if (!attempt) return "never run";
  if (attempt.error !== null) return `${attempt.error.code}: ${quote(attempt.error.message, redact)}`;
  const failed = attempt.grades.filter(({ passed }) => passed === false).map(({ type }) => type);
  const answer = attempt.outputText === null ? [] : [`the answer: ${quote(attempt.outputText, redact)}`];
  return [failed.join(", "), ...answer].join("; ");
}

/** Redacted before it is cut, because half a key would not be found. */
function quote(text: string, redact: Redact): string {
  const known = redact(text);
  return known.length <= MAX_QUOTE ? known : `${known.slice(0, MAX_QUOTE).toWellFormed()}…`;
}

function nameOf(target: Target): string {
  const what = target.type === "openai-compat" ? target.model : target.type === "cli" ? target.program : target.tool;
  return `${target.id} (${target.type}, ${what})`;
}

/** Such as `recall@5`, with its place in the suite if there are several of the same name. */
function graderName(graders: Grader[], index: number): string {
  const names = graders.map((grader) => {
    if (grader.type === "llm-judge") {
      return `llm-judge (${grader.mode === "rubric" ? "rubric" : `against ${grader.against}`})`;
    }
    return "k" in grader && grader.k !== undefined ? `${grader.type}@${grader.k}` : grader.type;
  });
  const name = names[index] ?? "grader";
  return names.filter((other) => other === name).length > 1 ? `${name}, grader ${index + 1}` : name;
}

function missing(count: number, what: string): string {
  return count === 0 ? "" : ` (calls without a known ${what}: ${count})`;
}

/** Up to nine decimals, which is a whole nUSD, and at least two. */
function usd(amount: number | null): string {
  if (amount === null) return UNKNOWN;
  return amount.toFixed(9).replace(/(\.\d\d\d*?)0+$/, "$1");
}

function percent(share: number | null): string {
  if (share === null) return UNKNOWN;
  const text = (share * 100).toFixed(1);
  // One failed case in thousands is not "100.0 %".
  if (share < 1 && text === "100.0") return "> 99.9 %";
  return share > 0 && text === "0.0" ? "< 0.1 %" : `${text} %`;
}

function milliseconds(value: number | null): string {
  return value === null ? UNKNOWN : `${Math.round(value)} ms`;
}

function signed(value: number): string {
  const text = value.toFixed(4);
  if (Number(text) === 0) return "0.0000";
  return value > 0 ? `+${text}` : text;
}

function pValue(p: number): string {
  return p < 0.0001 ? "< 0.0001" : p.toFixed(4);
}
