import { createMemo, createSignal, For, Show } from "solid-js";

import { askRuns } from "./api.ts";
import type { Listed, Summary } from "./api.ts";
import { TrendChart } from "./chart.tsx";
import { decimal, milliseconds, mrrOf, percent, runName, statusOf, targetName, time, usd, visible } from "./format.ts";
import { createAnswer } from "./live.ts";
import { compareHref, Link, navigate, runHref } from "./router.tsx";
import { Boundary, Mark } from "./ui.tsx";

export function RunsScreen() {
  const runs = createAnswer(askRuns);
  return (
    <>
      <h1>Runs & Trends</h1>
      <Boundary>
        <Show
          when={runs().length > 0}
          fallback={
            <p class="panel">
              There is no run yet. Make one in a terminal: <code>llm-eval run suite.yaml</code>
            </p>
          }
        >
          <Trends runs={runs()} />
          <RunList runs={runs()} />
        </Show>
      </Boundary>
    </>
  );
}

const CHARTS: {
  title: string;
  value: (summary: Summary) => number | null;
  format: (value: number | null) => string;
  isShare?: boolean;
  note?: string;
}[] = [
  { title: "Pass rate", value: ({ passRate }) => passRate, format: percent, isShare: true },
  { title: "MRR", value: mrrOf, format: decimal, isShare: true },
  { title: "costPerPass, USD", value: ({ costPerPass }) => costPerPass, format: usd },
  {
    title: "p95 latency",
    value: ({ latencyMs }) => latencyMs.p95,
    format: milliseconds,
    note: "With fewer than 20 answers, this is the slowest one.",
  },
  { title: "peakShare", value: ({ peakShare }) => peakShare, format: percent, isShare: true },
  { title: "promptCacheHitRate", value: (summary) => summary.promptCacheHitRate, format: percent, isShare: true },
];

const groupOf = ({ run }: Listed) => JSON.stringify([run.suiteName, run.targetId, run.gradersHash]);

interface Group {
  key: string;
  /** The newest first. */
  runs: Listed[];
}

const isCompleted = ({ run }: Listed) => run.status === "completed";

const nameOf = (one: Listed | undefined) => `${one?.run.suiteName}, ${one?.run.targetId}`;

/** Two groups can have the same suite and target. Then the newest run says which one it is. */
function groupName({ key, runs }: Group, groups: Group[]): string {
  const name = nameOf(runs[0]);
  const isUnique = groups.every((other) => other.key === key || nameOf(other.runs[0]) !== name);
  return visible(isUnique ? name : `${name}, graders as in run #${runs[0]?.run.id}`);
}

/** Runs of another suite or target ask something else, and other graders are another measure. So a line has only those of one. */
function Trends(props: { runs: Listed[] }) {
  const groups = createMemo(() => [...Map.groupBy(props.runs, groupOf)].map(([key, runs]) => ({ key, runs })));
  // What is shown stays, also if a run of another suite becomes the newest one.
  const [chosen, setChosen] = createSignal<string | undefined>((before) =>
    groups().some(({ key }) => key === before)
      ? before
      : (groups().find(({ runs }) => runs.some(isCompleted)) ?? groups()[0])?.key,
  );
  const group = () => groups().find(({ key }) => key === chosen());
  const completed = () => group()?.runs.filter(isCompleted) ?? [];
  const left = () => (group()?.runs.length ?? 0) - completed().length;
  return (
    <section class="flex flex-col gap-3" aria-label="Trends">
      <div class="flex flex-wrap items-center gap-3">
        <h2>Trends</h2>
        <label class="flex min-w-0 items-center gap-2">
          Suite, target and graders
          <select class="control" value={chosen()} onChange={(event) => setChosen(event.currentTarget.value)}>
            <For each={groups()} keyed={({ key }) => key}>
              {(one) => <option value={one().key}>{groupName(one(), groups())}</option>}
            </For>
          </select>
        </label>
        <Show when={left() > 0}>
          <span class="text-muted">Not in the charts, because they are not completed: {left()}</span>
        </Show>
      </div>
      <div class="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        <For each={CHARTS}>
          {(chart) => (
            <TrendChart
              title={chart.title}
              format={chart.format}
              isShare={chart.isShare === true}
              note={chart.note}
              points={completed()
                .toReversed()
                .map(({ run, summary }) => {
                  const value = chart.value(summary);
                  return { runId: run.id, name: runName(run), value: typeof value === "number" ? value : null };
                })}
            />
          )}
        </For>
      </div>
    </section>
  );
}

function Side(props: { name: "A" | "B"; id: number; chosen: string | null; onChoose: (id: string) => void }) {
  return (
    <input
      type="radio"
      name={props.name}
      value={props.id}
      checked={props.chosen === String(props.id)}
      aria-label={`Run ${props.id} as ${props.name}`}
      onChange={() => props.onChoose(String(props.id))}
    />
  );
}

function RunList(props: { runs: Listed[] }) {
  const [a, setA] = createSignal<string | null>(null);
  const [b, setB] = createSignal<string | null>(null);
  return (
    <section class="panel" aria-label="Runs">
      <div class="mb-3 flex flex-wrap items-center gap-3">
        <h2>Runs</h2>
        <button
          type="button"
          class="button"
          disabled={a() === null || b() === null}
          onClick={() => navigate(compareHref({ a: a(), b: b() }))}
        >
          Compare A vs B
        </button>
        <span class="text-muted">
          {a() === null || b() === null ? "Choose a run as A and one as B." : `#${a()} vs #${b()}`}
        </span>
      </div>
      <div class="scroll">
        <table class="w-full">
          <thead>
            <tr>
              <th>A</th>
              <th>B</th>
              <th>Run</th>
              <th>Suite</th>
              <th>Target</th>
              <th>Label</th>
              <th>Status</th>
              <th>Started</th>
              <th class="number">k</th>
              <th class="number">Cases</th>
              <th class="number">Pass rate</th>
              <th class="number">MRR</th>
              <th class="number">costPerPass, USD</th>
              <th class="number">Cost, USD</th>
              <th class="number">Spent, USD</th>
              <th class="number">p95 latency</th>
              <th class="number">peakShare</th>
              <th class="number">promptCacheHitRate</th>
              <th class="number">responseCacheHitRate</th>
            </tr>
          </thead>
          <tbody>
            <For each={props.runs} keyed={({ run }) => run.id}>
              {(one) => {
                const run = () => one().run;
                const summary = () => one().summary;
                return (
                  <tr>
                    <td>
                      <Side name="A" id={run().id} chosen={a()} onChoose={setA} />
                    </td>
                    <td>
                      <Side name="B" id={run().id} chosen={b()} onChoose={setB} />
                    </td>
                    <td class="whitespace-nowrap">
                      <Link href={runHref(run().id)}>#{run().id} cases</Link>
                      <Show when={run().baselineRunId}>
                        {(baseline) => (
                          <>
                            {" · "}
                            <Link href={compareHref({ a: String(baseline()), b: String(run().id) })}>
                              vs #{baseline()}
                            </Link>
                          </>
                        )}
                      </Show>
                    </td>
                    <td class="min-w-24">{visible(run().suiteName)}</td>
                    <td class="min-w-40">{targetName(run())}</td>
                    <td class="break-words">{visible(run().label ?? "")}</td>
                    <td>
                      <Mark word={statusOf(run())} mark={run().status} />
                      <Show when={summary().missingAttempts > 0}>
                        <div class="text-muted text-xs">attempts not run: {summary().missingAttempts}</div>
                      </Show>
                    </td>
                    <td class="whitespace-nowrap">{time(run().startedAt)}</td>
                    <td class="number">{run().k}</td>
                    <td class="number">{one().cases}</td>
                    <td class="number">{percent(summary().passRate)}</td>
                    <td class="number">{decimal(mrrOf(summary()))}</td>
                    <td class="number">{usd(summary().costPerPass)}</td>
                    <td class="number">{usd(summary().totalCostUsd)}</td>
                    <td class="number">{usd(summary().totalSpentUsd)}</td>
                    <td class="number">{milliseconds(summary().latencyMs.p95)}</td>
                    <td class="number">{percent(summary().peakShare)}</td>
                    <td class="number">{percent(summary().promptCacheHitRate)}</td>
                    <td class="number">{percent(summary().responseCacheHitRate)}</td>
                  </tr>
                );
              }}
            </For>
          </tbody>
        </table>
      </div>
    </section>
  );
}
