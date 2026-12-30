import { For, isPending, Repeat, Show } from "solid-js";

import { askCase, askRun } from "./api.ts";
import type { Attempt, JudgeCall, Run, RunPage } from "./api.ts";
import { Answer, AttemptMark, Grades, Request } from "./attempt.tsx";
import {
  graderName,
  incompleteNote,
  metricsOf,
  milliseconds,
  statusOf,
  targetName,
  time,
  UNKNOWN,
  usdOfNano,
  visible,
} from "./format.ts";
import type { Fact } from "./format.ts";
import { createAnswer } from "./live.ts";
import { compareHref, Link, runHref } from "./router.tsx";
import { Boundary, Facts, Mark, Text } from "./ui.tsx";

export function CaseScreen(props: { runId: string; caseId: string | null }) {
  const page = createAnswer(
    () => askRun(props.runId),
    () => props.runId,
  );
  return (
    <>
      <h1>Case Inspector</h1>
      <Boundary>
        <RunHead page={page()} caseId={props.caseId} />
        <div class="grid items-start gap-4 lg:grid-cols-[18rem_minmax(0,1fr)]">
          <CaseList page={page()} caseId={props.caseId} />
          <Show when={props.caseId} fallback={<p class="panel">Choose a case of this run.</p>}>
            {(caseId) => (
              <Boundary>
                <CaseDetail runId={props.runId} caseId={caseId()} />
              </Boundary>
            )}
          </Show>
        </div>
      </Boundary>
    </>
  );
}

function RunHead(props: { page: RunPage; caseId: string | null }) {
  const run = () => props.page.run;
  const facts = (): Fact[] => [
    { name: "suite", value: run().suiteName },
    { name: "target", value: targetName(run()) },
    { name: "label", value: run().label ?? "none" },
    { name: "started", value: time(run().startedAt) },
    { name: "attempts per case (k)", value: String(run().k) },
    ...metricsOf(run(), props.page.summary),
  ];
  return (
    <section class="panel" aria-label="Run">
      <div class="mb-3 flex flex-wrap items-center gap-3">
        <h2>Run #{run().id}</h2>
        <Mark word={statusOf(run())} mark={run().status} />
        <Show when={run().baselineRunId}>
          {(baseline) => (
            <Link href={compareHref({ a: String(baseline()), b: String(run().id), case: props.caseId })}>
              Compare with its baseline, #{baseline()}
            </Link>
          )}
        </Show>
      </div>
      <Facts facts={facts()} />
      <Show when={incompleteNote(run())}>{(note) => <p class="text-warn mt-3">{note()}</p>}</Show>
    </section>
  );
}

function CaseList(props: { page: RunPage; caseId: string | null }) {
  return (
    <nav class="panel max-h-96 overflow-y-auto lg:max-h-[80vh]" aria-label="Cases">
      <h2 class="mb-2">Cases: {props.page.summary.cases.length}</h2>
      <ul class="flex flex-col gap-1">
        <For each={props.page.summary.cases} keyed={({ caseId }) => caseId}>
          {(one) => (
            <li class="flex flex-wrap justify-between gap-x-2">
              <Link
                href={runHref(props.page.run.id, one().caseId)}
                current={one().caseId === props.caseId}
                class="aria-[current=page]:text-ink min-w-0 break-all aria-[current=page]:font-semibold"
              >
                {visible(one().caseId)}
              </Link>
              <span class="whitespace-nowrap">
                <Mark word={one().verdict ?? "no verdict"} />{" "}
                <span class="text-muted tabular-nums">
                  {one().passed}/{one().attempts}
                </span>
              </span>
            </li>
          )}
        </For>
      </ul>
    </nav>
  );
}

function CaseDetail(props: { runId: string; caseId: string }) {
  const page = createAnswer(
    () => askCase(props.runId, props.caseId),
    () => JSON.stringify([props.runId, props.caseId]),
  );
  const attemptAt = (index: number) => page().attempts.find(({ attemptIndex }) => attemptIndex === index);
  return (
    <section
      class={["flex min-w-0 flex-col gap-4", { "opacity-50": isPending(() => page()) }]}
      aria-busy={isPending(() => page()) ? "true" : "false"}
      aria-label="Case"
    >
      <h2 class="break-all">{visible(page().caseId)}</h2>
      <Repeat count={page().run.k}>
        {(index) => (
          <article class="panel flex flex-col gap-3">
            <div class="flex flex-wrap items-center gap-3">
              <h3>
                Attempt {index + 1} of {page().run.k}
              </h3>
              <Show when={attemptAt(index)} fallback={<span class="text-muted">has not run</span>}>
                {(attempt) => <AttemptMark attempt={attempt()} />}
              </Show>
            </div>
            <Show when={attemptAt(index)}>{(attempt) => <AttemptDetail run={page().run} attempt={attempt()} />}</Show>
          </article>
        )}
      </Repeat>
    </section>
  );
}

type Call = Pick<
  JudgeCall,
  "costNusd" | "spentNusd" | "isPeak" | "responseCacheHit" | "usage" | "responseModel" | "systemFingerprint"
>;

/** What an answer and a call of the judge have in common. */
function callFacts(call: Call): Fact[] {
  const { usage, isPeak } = call;
  const rows: [string, string | number | undefined][] = [
    ["cost at peak price, USD", usdOfNano(call.costNusd)],
    ["spent, USD", usdOfNano(call.spentNusd)],
    ["peak", isPeak === null ? UNKNOWN : isPeak ? "yes" : "no"],
    ["from the response cache", call.responseCacheHit ? "yes" : "no"],
    ["prompt tokens", usage?.promptTokens],
    ["of them cache hits", usage?.promptCacheHitTokens],
    ["completion tokens", usage?.completionTokens],
    ["of them reasoning", usage?.reasoningTokens],
    ["responseModel", call.responseModel ?? undefined],
    ["systemFingerprint", call.systemFingerprint ?? undefined],
  ];
  return rows.map(([name, value]) => ({ name, value: String(value ?? UNKNOWN) }));
}

function AttemptDetail(props: { run: Run; attempt: Attempt }) {
  const facts = (): Fact[] => [
    { name: "latency", value: milliseconds(props.attempt.latencyMs) },
    ...callFacts(props.attempt),
    { name: "finishReason", value: props.attempt.finishReason ?? UNKNOWN },
    { name: "started", value: time(props.attempt.startedAt) },
  ];
  const judges = () => [...new Set(props.attempt.judgeCalls.map(({ graderIndex }) => graderIndex))];
  return (
    <>
      <Facts facts={facts()} />
      <Request request={props.attempt.request} />
      <div>
        <h3>Answer, redacted</h3>
        <Answer attempt={props.attempt} />
        <Show when={props.attempt.outputFiles}>
          {(files) => (
            <>
              <h3 class="mt-3">Ranked files: {files().length}</h3>
              <ol class="list-inside list-decimal font-mono text-xs break-all">
                <For each={files()} keyed={false}>
                  {(file) => <li>{visible(file())}</li>}
                </For>
              </ol>
            </>
          )}
        </Show>
      </div>
      <div>
        <h3>Grades</h3>
        <Grades run={props.run} attempt={props.attempt} />
      </div>
      <For each={judges()}>
        {(graderIndex) => <Judge run={props.run} attempt={props.attempt} graderIndex={graderIndex} />}
      </For>
    </>
  );
}

const ORDERS: Record<JudgeCall["callOrder"], string> = {
  single: "single: every criterion in one call",
  AB: "(AB): this answer stands first",
  BA: "(BA): this answer stands second",
};

function Judge(props: { run: Run; attempt: Attempt; graderIndex: number }) {
  const calls = () => props.attempt.judgeCalls.filter(({ graderIndex }) => graderIndex === props.graderIndex);
  const isPair = () => calls().some(({ callOrder }) => callOrder !== "single");
  /** As the grader has decided it: win, loss, tie or inconsistent. There is no grade if a call failed. */
  const result = () => {
    const grade = props.attempt.grades.find(({ graderIndex }) => graderIndex === props.graderIndex);
    const { result: found } = (grade?.details ?? {}) as { result?: unknown };
    return typeof found === "string" ? found : null;
  };
  return (
    <section class="border-line border-t pt-3">
      <div class="mb-2 flex flex-wrap items-center gap-3">
        <h3>Judge calls of {graderName(props.run, props.graderIndex)}</h3>
        <Show when={isPair()}>
          <Show when={result()} fallback={<Mark word="ungraded" />}>
            {(word) => (
              <>
                <Mark word={word()} />
                <span class="text-muted">
                  {word() === "inconsistent"
                    ? "The two orders contradict each other, so this pair proves nothing."
                    : "Both orders say the same."}
                </span>
              </>
            )}
          </Show>
        </Show>
      </div>
      <div class={["grid gap-3", { "xl:grid-cols-2": isPair() }]}>
        <For each={calls()} keyed={({ callOrder }) => callOrder}>
          {(call) => (
            <div class="border-line flex min-w-0 flex-col gap-2 rounded border p-3">
              <h4 class="font-medium">{ORDERS[call().callOrder]}</h4>
              <p>
                Verdict: <strong>{visible(call().verdict ?? "none")}</strong>
              </p>
              <Show when={call().error}>
                {(error) => (
                  <p class="text-bad break-words">
                    {error().code}: {visible(error().message)}
                  </p>
                )}
              </Show>
              <Show when={call().responseText !== null}>
                <Text label="Response of the judge" text={call().responseText ?? ""} />
              </Show>
              <Facts facts={callFacts(call())} />
              <Request request={call().request} />
            </div>
          )}
        </For>
      </div>
    </section>
  );
}
