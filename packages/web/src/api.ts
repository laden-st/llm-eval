import type { AppType } from "@llm-eval/server";
import { hc } from "hono/client";
import type { InferResponseType } from "hono/client";

const client = hc<AppType>("/");
const { runs, compare } = client.api;

export type Listed = InferResponseType<typeof runs.$get>[number];
export type RunPage = InferResponseType<(typeof runs)[":id"]["$get"]>;
export type CasePage = InferResponseType<(typeof runs)[":id"]["cases"][":caseId"]["$get"]>;
export type Compared = InferResponseType<typeof compare.$get>;

export type Run = Listed["run"];
export type Summary = Listed["summary"];
export type Attempt = CasePage["attempts"][number];
export type JudgeCall = Attempt["judgeCalls"][number];
export type Grade = Attempt["grades"][number];
export type Comparison = Compared["comparison"];
export type ComparedCase = Comparison["cases"][number];

let open = 0;

/** Whether an answer is still on its way. */
export function isAsking(): boolean {
  return open > 0;
}

interface Answer<T> {
  ok: boolean;
  status: number;
  json(): Promise<T>;
}

async function ask<T>(send: () => Promise<Answer<T>>): Promise<T> {
  open += 1;
  try {
    const answer = await send().catch((cause: unknown) => {
      throw new Error("llm-eval serve does not answer. Is it still running?", { cause });
    });
    if (answer.ok) return await answer.json();
    const body = (await answer.json().catch(() => null)) as { error?: unknown } | null;
    throw new Error(typeof body?.error === "string" ? body.error : `The server answered with ${answer.status}`);
  } finally {
    open -= 1;
  }
}

export const askRuns = () => ask(() => runs.$get());
export const askRun = (id: string) => ask(() => runs[":id"].$get({ param: { id } }));
/** `hono/client` puts a parameter into the path as it is, and an id can have a `/` or a `?`. */
export const askCase = (id: string, caseId: string) =>
  ask(() => runs[":id"].cases[":caseId"].$get({ param: { id, caseId: encodeURIComponent(caseId) } }));
export const askComparison = (a: string, b: string) => ask(() => compare.$get({ query: { a, b } }));

/** For `equals` of a memo: an answer with nothing new in it draws nothing again. */
export function sameData(one: unknown, other: unknown): boolean {
  return JSON.stringify(one) === JSON.stringify(other);
}
