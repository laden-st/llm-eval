import type { Run, RunPage, Summary } from "./api.ts";

/**
 * The same words and rules as `report/content.ts` of `packages/core`, which cannot be imported: it would bring Node into the bundle.
 * The server can redact a number that is equal to a secret, and then a text comes here in spite of its type.
 */
export const UNKNOWN = "n/a";

type Amount = number | null | undefined;

function shown(value: Amount, format: (value: number) => string): string {
  if (value === null || value === undefined) return UNKNOWN;
  return typeof value === "number" ? format(value) : String(value);
}

/** Up to nine decimals, which is a whole nUSD, and at least two. */
export function usd(amount: Amount): string {
  return shown(amount, (value) => value.toFixed(9).replace(/(\.\d\d\d*?)0+$/, "$1"));
}

export function usdOfNano(amount: Amount): string {
  return shown(amount, (value) => usd(value / 1e9));
}

export function percent(share: Amount): string {
  return shown(share, (value) => {
    const text = (value * 100).toFixed(1);
    // One failed case in thousands is not "100.0 %".
    if (value < 1 && text === "100.0") return "> 99.9 %";
    return value > 0 && text === "0.0" ? "< 0.1 %" : `${text} %`;
  });
}

export function milliseconds(value: Amount): string {
  return shown(value, (known) => `${Math.round(known)} ms`);
}

export function decimal(value: Amount): string {
  return shown(value, (known) => known.toFixed(4));
}

export function signed(value: Amount): string {
  return shown(value, (known) => {
    const text = known.toFixed(4);
    if (Number(text) === 0) return "0.0000";
    return known > 0 ? `+${text}` : text;
  });
}

export function pValue(p: Amount): string {
  return shown(p, (known) => (known < 0.0001 ? "< 0.0001" : known.toFixed(4)));
}

/** In the time zone of the reader. */
export function time(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, { dateStyle: "short", timeStyle: "medium" });
}

function escaped(character: string): string {
  return String.raw`\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;
}

/** Makes control characters visible, also those that turn a line around. Line breaks, also those of Windows, and tabs stay. */
export function visible(text: string): string {
  return text.replace(/\r\n|[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, (found) =>
    found === "\r\n" || found === "\n" || found === "\t" ? found : escaped(found),
  );
}

export function messageOf(error: unknown): string {
  return visible(error instanceof Error ? error.message : String(error));
}

export function statusOf({ status, stopReason }: Run): string {
  return stopReason === null ? status : `${status} (${stopReason})`;
}

export function targetName({ target }: Run): string {
  const what = target.type === "openai-compat" ? target.model : target.type === "cli" ? target.program : target.tool;
  return visible(`${target.id} (${target.type}, ${what})`);
}

export function runName(run: Run): string {
  return visible(`#${run.id} ${run.suiteName}, ${run.targetId}${run.label === null ? "" : `, ${run.label}`}`);
}

/** Such as `recall@5`, with its place in the suite if there are several of the same name. */
export function graderName(run: Run, index: number): string {
  const names = run.graders.map((grader) => {
    if (grader.type === "llm-judge") {
      return `llm-judge (${grader.mode === "rubric" ? "rubric" : `against ${grader.against}`})`;
    }
    return "k" in grader && grader.k !== undefined ? `${grader.type}@${grader.k}` : grader.type;
  });
  const name = names[index] ?? "grader";
  return names.filter((other) => other === name).length > 1 ? `${name}, grader ${index + 1}` : name;
}

export function mrrOf(summary: Summary): number | null {
  return summary.scores.find(({ type }) => type === "mrr")?.mean ?? null;
}

function missing(count: number): string {
  return count === 0 ? "" : ` (calls without a known amount: ${count})`;
}

export interface Fact {
  name: string;
  value: string;
}

/** `null` for a run that has come to its end. */
export function incompleteNote({ id, status }: Run): string | null {
  return status === "completed"
    ? null
    : `Run ${id} is ${status}: its numbers are those of the attempts that were made.`;
}

/** Names as in docs/METHODOLOGY.md. */
export function metricsOf(run: Run, summary: RunPage["summary"]): Fact[] {
  const { verdicts, latencyMs, k } = summary;
  const rows: [string, string][] = [
    ["pass rate", percent(summary.passRate)],
    [`pass@${k}`, percent(summary.passAtK)],
    [`pass^${k}`, percent(summary.passHatK)],
    ["cases: pass, flaky, fail", `${verdicts.pass}, ${verdicts.flaky}, ${verdicts.fail}`],
    ["attempts: ungraded, never run", `${summary.ungradedAttempts}, ${summary.missingAttempts}`],
    ...summary.scores.map(({ graderIndex, mean, cases }): [string, string] => [
      graderName(run, graderIndex),
      decimal(mean) + (cases < summary.cases.length ? ` (${cases} of ${summary.cases.length} cases)` : ""),
    ]),
    ["totalCostUsd", usd(summary.totalCostUsd) + missing(summary.callsWithoutCost)],
    ["totalSpentUsd", usd(summary.totalSpentUsd) + missing(summary.callsWithoutSpent)],
    ["costPerPass, USD", usd(summary.costPerPass)],
    ["promptCacheHitRate", percent(summary.promptCacheHitRate)],
    ["responseCacheHitRate", percent(summary.responseCacheHitRate)],
    ["peakShare", percent(summary.peakShare)],
    ["judgeConsistency", percent(summary.judgeConsistency)],
    [
      "latency p50, p95, p99",
      latencyMs.answers === 0
        ? UNKNOWN
        : `${[latencyMs.p50, latencyMs.p95, latencyMs.p99].map(milliseconds).join(", ")} (answers: ${latencyMs.answers})`,
    ],
  ];
  return rows.map(([name, value]) => ({ name, value }));
}
