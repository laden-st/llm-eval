import { createMemo, For, isPending, Repeat, Show } from "solid-js";

import { askCase, askComparison, askRuns } from "./api.ts";
import type { CasePage, Compared, ComparedCase, Comparison, Listed } from "./api.ts";
import { Answer, AttemptMark, Grades } from "./attempt.tsx";
import {
  decimal,
  graderName,
  incompleteNote,
  metricsOf,
  percent,
  pValue,
  runName,
  signed,
  statusOf,
  targetName,
  time,
  UNKNOWN,
  visible,
} from "./format.ts";
import type { Fact } from "./format.ts";
import { createAnswer } from "./live.ts";
import { changeQuery, compareHref, Link, query, runHref } from "./router.tsx";
import { Boundary, Mark } from "./ui.tsx";

/** With fewer changed cases, the sign test cannot give a p-value below 0.05. */
const MIN_CHANGED = 6;

function chosen() {
  const [a, b] = [query("a"), query("b")];
  return a !== null && b !== null && { a, b };
}

export function CompareScreen() {
  return (
    <>
      <h1>Side-by-Side Diff: A vs B</h1>
      <Boundary>
        <Choice />
      </Boundary>
      <Show when={chosen()} fallback={<p class="panel">Choose two runs. B is compared with A, the older one.</p>}>
        {(runs) => (
          <Boundary>
            <Result a={runs().a} b={runs().b} />
          </Boundary>
        )}
      </Show>
    </>
  );
}

function RunSelect(props: { side: "a" | "b"; runs: Listed[] }) {
  return (
    <label class="flex min-w-0 items-center gap-2">
      <strong>{props.side.toUpperCase()}</strong>
      <select
        class="control"
        value={query(props.side) ?? ""}
        onChange={(event) => changeQuery({ [props.side]: event.currentTarget.value })}
      >
        <option value="">Choose a run</option>
        <For each={props.runs} keyed={({ run }) => run.id}>
          {(one) => (
            <option value={one().run.id}>
              {runName(one().run)}, {time(one().run.startedAt)}
            </option>
          )}
        </For>
      </select>
    </label>
  );
}

function Choice() {
  const runs = createAnswer(askRuns);
  return (
    <div class="flex flex-wrap items-center gap-4">
      <RunSelect side="a" runs={runs()} />
      <RunSelect side="b" runs={runs()} />
      <button
        type="button"
        class="button"
        disabled={query("a") === null || query("b") === null}
        onClick={() => {
          const now = new URLSearchParams(window.location.search);
          changeQuery({ a: now.get("b"), b: now.get("a") });
        }}
      >
        Swap
      </button>
    </div>
  );
}

function Result(props: { a: string; b: string }) {
  const compared = createAnswer(
    () => askComparison(props.a, props.b),
    () => JSON.stringify([props.a, props.b]),
  );
  return (
    <div
      class={["flex flex-col gap-4", { "opacity-50": isPending(() => compared()) }]}
      aria-busy={isPending(() => compared()) ? "true" : "false"}
    >
      <GatePanel compared={compared()} />
      <Totals compared={compared()} />
      <Paired compared={compared()} />
      <JudgedAgainstBaseline compared={compared()} />
      <LeftOut excluded={compared().comparison.excluded} />
      <Cases compared={compared()} />
    </div>
  );
}

const GATE = {
  0: { word: "no regression found", mark: "pass" },
  1: { word: "regression", mark: "regression" },
  3: { word: "no verdict", mark: "ungraded" },
};

function GatePanel(props: { compared: Compared }) {
  const gate = () => props.compared.comparison.gate;
  return (
    <section class="panel" aria-label="Gate">
      <h2>
        Gate: <Mark word={GATE[gate().exitCode].word} mark={GATE[gate().exitCode].mark} />{" "}
        <span class="text-muted font-normal">(exit code {gate().exitCode} with --fail-on-regression)</span>
      </h2>
      <Notes notes={gate().reasons} />
    </section>
  );
}

function Notes(props: { notes: string[] }) {
  return (
    <ul class="mt-2 list-inside list-disc break-words">
      <For each={props.notes}>{(note) => <li>{visible(note)}</li>}</For>
    </ul>
  );
}

function factsOf({ run, summary }: Compared["a"]): Fact[] {
  return [
    { name: "suite", value: visible(run.suiteName) },
    { name: "target", value: targetName(run) },
    { name: "label", value: visible(run.label ?? "none") },
    { name: "started", value: time(run.startedAt) },
    { name: "status", value: statusOf(run) },
    { name: "attempts per case (k)", value: String(run.k) },
    ...metricsOf(run, summary),
  ];
}

function valueIn(facts: Fact[], name: string): string {
  return facts.find((fact) => fact.name === name)?.value ?? UNKNOWN;
}

function totalsNotes({ a, b }: Compared): string[] {
  const notes = [a, b].flatMap(({ run }) => incompleteNote(run) ?? []);
  if (a.run.k !== b.run.k) {
    notes.push(
      "The runs have a different k. pass@k and pass^k are at the smaller one, but the costs are for all attempts.",
    );
  }
  return notes;
}

function Totals(props: { compared: Compared }) {
  const rows = createMemo(() => {
    const [before, after] = [factsOf(props.compared.a), factsOf(props.compared.b)];
    const names = [...new Set([...before, ...after].map(({ name }) => name))];
    return names.map((name) => ({ name, a: valueIn(before, name), b: valueIn(after, name) }));
  });
  return (
    <section class="panel" aria-label="Totals">
      <h2 class="mb-2">Totals</h2>
      <div class="scroll">
        <table>
          <thead>
            <tr>
              <th />
              <th>
                A: <Link href={runHref(props.compared.a.run.id)}>run #{props.compared.a.run.id}</Link>
              </th>
              <th>
                B: <Link href={runHref(props.compared.b.run.id)}>run #{props.compared.b.run.id}</Link>
              </th>
            </tr>
          </thead>
          <tbody>
            <For each={rows()} keyed={({ name }) => name}>
              {(row) => (
                <tr>
                  <th scope="row">{row().name}</th>
                  <td class="tabular-nums">{row().a}</td>
                  <td class="tabular-nums">{row().b}</td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </div>
      <Notes notes={totalsNotes(props.compared)} />
    </section>
  );
}

/** How far to trust the numbers, see docs/METHODOLOGY.md. The same as in the reports of the command line. */
function sensitivityNotes({ passRate }: Comparison, k: number): string[] {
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
  notes.push(
    '"Not significant" does not mean "no change": with few cases, only large changes are found.',
    "The p-values are not corrected for testing several metrics. The pass rate is the main result.",
  );
  if (k < 3) notes.push(`k is ${k}. For a model that does not always answer the same, use at least 3.`);
  return notes;
}

function Paired(props: { compared: Compared }) {
  const metrics = createMemo(() => {
    const { b, comparison } = props.compared;
    const { passRate, scores } = comparison;
    return [
      ...(passRate === null ? [] : [{ name: "pass rate", metric: passRate }]),
      ...scores.map((metric) => ({ name: graderName(b.run, metric.graderIndex), metric })),
    ];
  });
  const k = () => Math.min(props.compared.a.run.k, props.compared.b.run.k);
  return (
    <section class="panel" aria-label="Paired difference">
      <h2 class="mb-2">Paired difference, B − A</h2>
      <Show when={metrics().length > 0} fallback={<p>No case could be paired.</p>}>
        <div class="scroll">
          <table class="w-full">
            <thead>
              <tr>
                <th>Metric</th>
                <th class="number">Cases</th>
                <th class="number">A</th>
                <th class="number">B</th>
                <th class="number">B − A</th>
                <th class="number">Rose</th>
                <th class="number">Fell</th>
                <th class="number">p (sign test)</th>
                <th class="number">95 % interval</th>
                <th class="number">p (bootstrap)</th>
              </tr>
            </thead>
            <tbody>
              <For each={metrics()} keyed={({ name }) => name}>
                {(one) => {
                  const metric = () => one().metric;
                  const interval = () => {
                    const { bootstrap } = metric();
                    return bootstrap === null ? UNKNOWN : `${signed(bootstrap.low)} to ${signed(bootstrap.high)}`;
                  };
                  return (
                    <tr>
                      <th scope="row">{one().name}</th>
                      <td class="number">{metric().cases}</td>
                      <td class="number">{decimal(metric().meanA)}</td>
                      <td class="number">{decimal(metric().meanB)}</td>
                      <td class="number font-semibold">{signed(metric().difference)}</td>
                      <td class="number">{metric().signTest.wins}</td>
                      <td class="number">{metric().signTest.losses}</td>
                      <td class="number">{pValue(metric().signTest.p)}</td>
                      <td class="number">{interval()}</td>
                      <td class="number">{pValue(metric().bootstrap?.p)}</td>
                    </tr>
                  );
                }}
              </For>
            </tbody>
          </table>
        </div>
      </Show>
      <Notes notes={sensitivityNotes(props.compared.comparison, k())} />
    </section>
  );
}

function JudgedAgainstBaseline(props: { compared: Compared }) {
  return (
    <Show when={props.compared.comparison.againstBaseline.length > 0}>
      <section class="panel" aria-label="Judge against the baseline">
        <h2 class="mb-2">What the judge says about B against A</h2>
        <div class="scroll">
          <table>
            <thead>
              <tr>
                <th>Grader</th>
                <th class="number">B is better</th>
                <th class="number">A is better</th>
                <th class="number">Neither</th>
                <th class="number">p (sign test)</th>
              </tr>
            </thead>
            <tbody>
              <For each={props.compared.comparison.againstBaseline} keyed={({ graderIndex }) => graderIndex}>
                {(one) => (
                  <tr>
                    <th scope="row">{graderName(props.compared.b.run, one().graderIndex)}</th>
                    <td class="number">{one().wins}</td>
                    <td class="number">{one().losses}</td>
                    <td class="number">{one().ties}</td>
                    <td class="number">{pValue(one().p)}</td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>
        <p class="text-muted mt-2">Counted in cases. It has no influence on the gate.</p>
      </section>
    </Show>
  );
}

function LeftOut(props: { excluded: Comparison["excluded"] }) {
  return (
    <Show when={props.excluded.length > 0}>
      <section class="panel" aria-label="Cases that were left out">
        <h2 class="mb-2">Cases that were left out: {props.excluded.length}</h2>
        <ul class="max-h-60 overflow-y-auto">
          <For each={props.excluded} keyed={({ caseId }) => caseId}>
            {(one) => (
              <li class="break-words">
                <strong>{visible(one().caseId)}</strong>: {visible(one().reason)}
              </li>
            )}
          </For>
        </ul>
      </section>
    </Show>
  );
}

const FILTERS: { show: string; label: string; class: ComparedCase["class"] | null }[] = [
  { show: "all", label: "All", class: null },
  { show: "regressions", label: "Regressions", class: "regression" },
  { show: "improvements", label: "Improvements", class: "improvement" },
  { show: "flaky", label: "Flaky", class: "flaky" },
];

function Cases(props: { compared: Compared }) {
  const cases = () => props.compared.comparison.cases;
  const filter = () => FILTERS.find(({ show }) => show === query("show"));
  const ofClass = (wanted: ComparedCase["class"] | null) =>
    cases().filter((one) => wanted === null || one.class === wanted);
  const shown = () => ofClass(filter()?.class ?? null);
  return (
    <section class="panel" aria-label="Cases">
      <div class="mb-3 flex flex-wrap items-center gap-2">
        <h2 class="mr-2">Cases</h2>
        <For each={FILTERS}>
          {(one) => (
            <button
              type="button"
              class="button aria-pressed:border-accent aria-pressed:text-accent aria-pressed:font-semibold"
              aria-pressed={(filter()?.show ?? "all") === one.show ? "true" : "false"}
              onClick={() => changeQuery({ show: one.show === "all" ? null : one.show })}
            >
              {one.label} ({ofClass(one.class).length})
            </button>
          )}
        </For>
      </div>
      <Show when={shown().length > 0} fallback={<p class="text-muted">There is no such case.</p>}>
        <div class="max-h-96 overflow-auto">
          <table class="w-full">
            <thead class="bg-surface sticky top-0">
              <tr>
                <th>Case</th>
                <th>Change</th>
                <th>A</th>
                <th>B</th>
                <th class="number">Pass rate A</th>
                <th class="number">Pass rate B</th>
                <th class="number">B − A</th>
              </tr>
            </thead>
            <tbody>
              <For each={shown()} keyed={({ caseId }) => caseId}>
                {(one) => (
                  <tr class={{ "bg-page": one().caseId === query("case") }}>
                    <td class="break-all">
                      <Link
                        href={compareHref({ a: query("a"), b: query("b"), show: query("show"), case: one().caseId })}
                        follow={() => changeQuery({ case: one().caseId })}
                        current={one().caseId === query("case")}
                      >
                        {visible(one().caseId)}
                      </Link>
                    </td>
                    <td>
                      <Mark word={one().class} />
                    </td>
                    <td>
                      <Mark word={one().verdictA} />
                    </td>
                    <td>
                      <Mark word={one().verdictB} />
                    </td>
                    <td class="number">{percent(one().passRateA)}</td>
                    <td class="number">{percent(one().passRateB)}</td>
                    <td class="number">{signed(one().difference)}</td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>
      </Show>
      <Show when={query("case")} fallback={<p class="text-muted mt-3">Choose a case to see both answers.</p>}>
        {(caseId) => (
          <Boundary>
            <Pair a={String(props.compared.a.run.id)} b={String(props.compared.b.run.id)} caseId={caseId()} />
          </Boundary>
        )}
      </Show>
    </section>
  );
}

/** Both runs of one case: attempt 1 beside attempt 1, and so on. */
function Pair(props: { a: string; b: string; caseId: string }) {
  const one = createAnswer(
    () => askCase(props.a, props.caseId),
    () => JSON.stringify([props.a, props.caseId]),
  );
  const other = createAnswer(
    () => askCase(props.b, props.caseId),
    () => JSON.stringify([props.b, props.caseId]),
  );
  const isLoading = () => isPending(() => [one(), other()]);
  return (
    <section class={["mt-4", { "opacity-50": isLoading() }]} aria-label="Both answers">
      <div class="mb-2 flex flex-wrap items-center gap-x-4 gap-y-1">
        <h2 class="break-all">{visible(one().caseId)}</h2>
        <Link href={runHref(props.a, one().caseId)}>Inspect in A, #{props.a}</Link>
        <Link href={runHref(props.b, one().caseId)}>Inspect in B, #{props.b}</Link>
      </div>
      <Repeat count={Math.max(one().run.k, other().run.k)}>
        {(index) => (
          <div class="border-line grid gap-4 border-t py-3 lg:grid-cols-2">
            <Side name="A" page={one()} index={index} />
            <Side name="B" page={other()} index={index} />
          </div>
        )}
      </Repeat>
    </section>
  );
}

function Side(props: { name: string; page: CasePage; index: number }) {
  const attempt = () => props.page.attempts.find(({ attemptIndex }) => attemptIndex === props.index);
  return (
    <div class="flex min-w-0 flex-col gap-2">
      <h3>
        {props.name}, attempt {props.index + 1}
      </h3>
      <Show
        when={attempt()}
        fallback={
          <p class="text-muted">{props.index < props.page.run.k ? "It has not run." : "Not a part of this run."}</p>
        }
      >
        {(found) => (
          <>
            <AttemptMark attempt={found()} />
            <Answer attempt={found()} />
            <Grades run={props.page.run} attempt={found()} />
          </>
        )}
      </Show>
    </div>
  );
}
