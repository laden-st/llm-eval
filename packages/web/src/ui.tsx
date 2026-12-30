import { Errored, For, Loading } from "solid-js";
import type { Element } from "solid-js";

import { messageOf, visible } from "./format.ts";
import type { Fact } from "./format.ts";

/** What waits for an answer of the server, and what is shown if it does not come. */
export function Boundary(props: { children: Element }) {
  return (
    <Errored
      fallback={(error, retry) => (
        <div class="panel" role="alert">
          <h2 class="text-bad">This cannot be shown</h2>
          <p class="my-2 break-words">{messageOf(error())}</p>
          <button type="button" class="button" onClick={retry}>
            Try again
          </button>
        </div>
      )}
    >
      <Loading fallback={<p class="text-muted p-4">Loading…</p>}>{props.children}</Loading>
    </Errored>
  );
}

/** A text from a dataset, a model or a program. It is only ever text. */
export function Text(props: { text: string; label: string }) {
  return (
    <pre class="text" tabindex="0" role="region" aria-label={props.label}>
      {visible(props.text)}
    </pre>
  );
}

const MARKS: Record<string, { sign: string; tone: string }> = {
  pass: { sign: "✓", tone: "text-good" },
  improvement: { sign: "▲", tone: "text-good" },
  completed: { sign: "✓", tone: "text-good" },
  fail: { sign: "✕", tone: "text-bad" },
  regression: { sign: "▼", tone: "text-bad" },
  error: { sign: "✕", tone: "text-bad" },
  flaky: { sign: "≈", tone: "text-warn" },
  inconsistent: { sign: "≈", tone: "text-warn" },
  incomplete: { sign: "!", tone: "text-warn" },
  ungraded: { sign: "?", tone: "text-warn" },
};

/** A word with a sign, so that it can be told without its colour. `mark` chooses both, by default it is the word. */
export function Mark(props: { word: string; mark?: string }) {
  const mark = () => MARKS[props.mark ?? props.word] ?? { sign: "·", tone: "text-muted" };
  return (
    <span class={["font-medium whitespace-nowrap", mark().tone]}>
      <span aria-hidden="true">{mark().sign}</span> {visible(props.word)}
    </span>
  );
}

export function Facts(props: { facts: Fact[] }) {
  return (
    <dl class="flex flex-wrap gap-x-6 gap-y-2">
      <For each={props.facts} keyed={({ name }) => name}>
        {(fact) => (
          <div class="min-w-0">
            <dt class="text-muted text-xs">{fact().name}</dt>
            <dd class="break-words tabular-nums">{visible(fact().value)}</dd>
          </div>
        )}
      </For>
    </dl>
  );
}
