import { createMemo, createSignal, onSettled, refresh } from "solid-js";
import type { Accessor } from "solid-js";

import { isAsking, sameData } from "./api.ts";
import { messageOf } from "./format.ts";

export type LiveStatus = "connecting" | "live" | "reconnecting" | "off";

/** Long enough that several changes in a row become one reload. */
const REST_MS = 200;

const [liveStatus, setStatus] = createSignal<LiveStatus>("connecting");
const [reloadError, setReloadError] = createSignal<string | null>(null);
const reloads = new Set<() => void>();
const failed = new Map<() => void, string>();
let timer: number | undefined;

/** `reloadError` says why the screen can be older than the database. */
export { liveStatus, reloadError };

function note(reload: () => void, error: string | null): void {
  // An answer can come after its component has gone.
  if (error === null || !reloads.has(reload)) failed.delete(reload);
  else failed.set(reload, error);
  setReloadError([...failed.values()][0] ?? null);
}

/**
 * An answer of the server that is asked for again when the database has changed, for as long as the component is there. If that fails,
 * the last answer to the same `question` stays: the error of a reload is no reason to take away what is on the screen.
 */
export function createAnswer<T>(ask: () => Promise<T>, question: () => string = () => ""): Accessor<T> {
  let last: { question: string; answer: T } | undefined;
  const answer = createMemo(
    () => {
      const asked = question();
      return ask().then(
        (found) => {
          last = { question: asked, answer: found };
          note(reload, null);
          return found;
        },
        (error: unknown) => {
          if (last?.question !== asked) throw error;
          note(reload, messageOf(error));
          return last.answer;
        },
      );
    },
    { equals: sameData },
  );
  const reload = () => {
    refresh(answer);
  };
  onSettled(() => {
    reloads.add(reload);
    return () => {
      reloads.delete(reload);
      note(reload, null);
    };
  });
  return answer;
}

/** Never while an answer is on its way: a run that writes all the time would otherwise replace each question by the next one. */
function reloadSoon(): void {
  timer ??= window.setTimeout(() => {
    timer = undefined;
    if (isAsking()) reloadSoon();
    else for (const reload of reloads) reload();
  }, REST_MS);
}

/** Listens to the server while the page can be seen. Returns the function that ends it. */
export function listen(): () => void {
  let stop: (() => void) | undefined;
  // A browser has six connections to one address for all tabs, and an open stream holds one of them.
  const follow = () => {
    if (document.hidden) {
      stop?.();
      stop = undefined;
    } else {
      stop ??= openStream();
    }
  };
  follow();
  document.addEventListener("visibilitychange", follow);
  return () => {
    document.removeEventListener("visibilitychange", follow);
    stop?.();
  };
}

function openStream(): () => void {
  const source = new EventSource("/api/events");
  source.addEventListener("open", () => {
    setStatus("live");
    // The server does not tell later what changed while there was no connection, also before the first one.
    reloadSoon();
  });
  source.addEventListener("change", reloadSoon);
  source.addEventListener("error", () => {
    // After an answer that is not a stream, the browser does not try again.
    setStatus(source.readyState === EventSource.CLOSED ? "off" : "reconnecting");
  });
  return () => {
    source.close();
    window.clearTimeout(timer);
    timer = undefined;
  };
}
