import { createSignal } from "solid-js";
import type { Element } from "solid-js";

export type Route =
  | { screen: "runs" }
  | { screen: "compare" }
  | { screen: "case"; runId: string; caseId: string | null }
  | { screen: "unknown" };

const here = () => window.location.pathname + window.location.search;
const [address, setAddress] = createSignal(here());

const follow = () => {
  setAddress(here());
};

/** Follows the buttons of the browser. Returns the function that ends it. */
export function followHistory(): () => void {
  window.addEventListener("popstate", follow);
  return () => window.removeEventListener("popstate", follow);
}

/** `/`, `/compare` or `/runs`. */
const screenOf = (path: string) => path.split(/[/?]/)[1];

export function navigate(href: string): void {
  const [before, after] = [window.location.pathname, href];
  window.history.pushState(null, "", href);
  setAddress(here());
  if (before !== after.split("?")[0]) window.scrollTo(0, 0);
  // The link that was followed is gone with its screen, and the keyboard would start again at the top of the page.
  if (screenOf(before) !== screenOf(after)) document.querySelector("main")?.focus({ preventScroll: true });
}

export function route(): Route {
  const [path = "/"] = address().split("?");
  if (path === "/" || path === "/index.html") return { screen: "runs" };
  if (/^\/compare\/?$/.test(path)) return { screen: "compare" };
  const [, runId, caseId] = /^\/runs\/([^/]+)(?:\/cases\/([^/]+))?\/?$/.exec(path) ?? [];
  if (runId === undefined) return { screen: "unknown" };
  try {
    return { screen: "case", runId, caseId: caseId === undefined ? null : decodeURIComponent(caseId) };
  } catch {
    return { screen: "unknown" };
  }
}

export function query(name: string): string | null {
  return new URLSearchParams(address().split("?")[1]).get(name);
}

/**
 * Changes some fields of the query. From the address of the browser: `query()` still gives the old one while an answer is on its way, and
 * a second change would undo the first.
 */
export function changeQuery(changes: Record<string, string | null>): void {
  const params = new URLSearchParams(window.location.search);
  for (const [name, value] of Object.entries(changes)) {
    if (value) params.set(name, value);
    else params.delete(name);
  }
  navigate(`${window.location.pathname}?${params}`);
}

/** The address of the diff. What is not set is left out. */
export function compareHref(fields: Record<string, string | null>): string {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(fields)) if (value) params.set(name, value);
  return `/compare?${params}`;
}

export function runHref(runId: string | number, caseId?: string): string {
  return `/runs/${runId}${caseId === undefined ? "" : `/cases/${encodeURIComponent(caseId)}`}`;
}

/** `follow` is for a link whose address depends on the moment of the click. */
export function Link(props: {
  href: string;
  class?: string;
  current?: boolean;
  follow?: () => void;
  children: Element;
}) {
  const open = (event: MouseEvent) => {
    // The browser opens new tabs and windows itself.
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (props.follow) props.follow();
    else navigate(props.href);
  };
  return (
    <a href={props.href} class={props.class} aria-current={props.current ? "page" : undefined} onClick={open}>
      {props.children}
    </a>
  );
}
