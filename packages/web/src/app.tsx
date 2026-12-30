import { createEffect, Match, onSettled, Show, Switch } from "solid-js";

import { CaseScreen } from "./case.tsx";
import { CompareScreen } from "./compare.tsx";
import { visible } from "./format.ts";
import { listen, liveStatus, reloadError } from "./live.ts";
import type { LiveStatus } from "./live.ts";
import { followHistory, Link, route } from "./router.tsx";
import type { Route } from "./router.tsx";
import { RunsScreen } from "./runs.tsx";

const LIVE: Record<LiveStatus, string> = {
  connecting: "Connecting…",
  live: "● Live",
  reconnecting: "○ No connection to llm-eval serve, trying again…",
  off: "○ Live updates have ended. Reload the page",
};

function titleOf(at: Route): string {
  if (at.screen === "runs") return "Runs & Trends";
  if (at.screen === "compare") return "A vs B";
  if (at.screen === "unknown") return "Not found";
  return `Run ${at.runId}${at.caseId === null ? "" : `, ${visible(at.caseId)}`}`;
}

function caseRoute() {
  const at = route();
  return at.screen === "case" && at;
}

export function App() {
  onSettled(() => {
    const ends = [followHistory(), listen()];
    return () => {
      for (const end of ends) end();
    };
  });
  createEffect(
    () => titleOf(route()),
    (title) => {
      document.title = `${title} · llm-eval`;
    },
  );
  return (
    <>
      <header class="border-line bg-surface border-b">
        <div class="mx-auto flex max-w-screen-2xl flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3">
          <strong>llm-eval</strong>
          <nav class="flex gap-4" aria-label="Screens">
            <Link href="/" current={route().screen === "runs"} class="aria-[current=page]:text-ink">
              Runs & Trends
            </Link>
            <Link href="/compare" current={route().screen === "compare"} class="aria-[current=page]:text-ink">
              A vs B
            </Link>
          </nav>
          <span class="text-muted ml-auto text-xs" role="status">
            {LIVE[liveStatus()]}
          </span>
        </div>
      </header>
      <main class="mx-auto flex max-w-screen-2xl flex-col gap-4 p-4 outline-none" tabindex="-1">
        <Show when={reloadError()}>
          {(message) => (
            <p class="text-warn break-words" role="alert">
              This can be out of date, because the last reload has failed: {message()}
            </p>
          )}
        </Show>
        <Switch
          fallback={
            <div class="panel">
              <h1>There is no such page</h1>
              <Link href="/">All runs</Link>
            </div>
          }
        >
          <Match when={route().screen === "runs"}>
            <RunsScreen />
          </Match>
          <Match when={route().screen === "compare"}>
            <CompareScreen />
          </Match>
          <Match when={caseRoute()}>{(at) => <CaseScreen runId={at().runId} caseId={at().caseId} />}</Match>
        </Switch>
      </main>
    </>
  );
}
