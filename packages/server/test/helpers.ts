import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import type { TestContext } from "node:test";

import {
  createRun,
  finishRun,
  graderSchema,
  loadPricing,
  openDatabase,
  saveAttempt,
  targetSchema,
} from "@llm-eval/core";
import type { NewAttempt, NewRun, Store } from "@llm-eval/core";

import { startServer } from "../src/index.ts";
import type { RunningServer, ServerOptions } from "../src/index.ts";

export const AT = new Date("2026-12-28T12:00:00Z");

const cleanups = new WeakMap<TestContext, (() => void | Promise<void>)[]>();

/** After the test, the last one first: Windows does not delete an open file. */
function cleanUp(t: TestContext, work: () => void | Promise<void>): void {
  const known = cleanups.get(t);
  if (known) {
    known.push(work);
    return;
  }
  const list = [work];
  cleanups.set(t, list);
  t.after(async () => {
    await list.toReversed().reduce(async (before, one) => {
      await before;
      await one();
    }, Promise.resolve());
  });
}

export function tempFolder(t: TestContext): string {
  const folder = mkdtempSync(join(tmpdir(), "llm-eval-server-"));
  cleanUp(t, () => rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return folder;
}

/** A database in a new folder. Nothing is redacted when it is written, so that a test sees what the server does. */
export function newStore(t: TestContext): Store & { file: string } {
  const file = join(tempFolder(t), "test.db");
  const db = openDatabase(file);
  cleanUp(t, () => {
    if (db.isOpen) db.close();
  });
  return { file, db, redact: String };
}

export interface TestServer extends RunningServer {
  /** What `onError` got. */
  errors: unknown[];
}

/** The real server on a free port. */
export async function serve(t: TestContext, options: Pick<ServerOptions, "db"> & Partial<ServerOptions>) {
  const errors: unknown[] = [];
  // Without a UI, unless a test makes one: `packages/web/dist` can be there or not.
  const webRoot = join(tempFolder(t), "no-dist");
  const server = await startServer({ env: {}, port: 0, webRoot, onError: (error) => errors.push(error), ...options });
  let open = true;
  const close = async () => {
    if (open) await server.close();
    open = false;
  };
  cleanUp(t, close);
  return { url: server.url, close, errors } satisfies TestServer;
}

export interface Answer {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/** Sends exactly this path and these headers. `fetch` would tidy up the first and refuse to set `Host`. */
export async function ask(
  url: string,
  path: string,
  { method = "GET", headers = {} }: { method?: string; headers?: Record<string, string> } = {},
): Promise<Answer> {
  const { hostname, port } = new URL(url);
  const sent = request({ hostname, port, path, method, headers, agent: false });
  sent.end();
  const [response] = (await once(sent, "response")) as [IncomingMessage];
  return { status: response.statusCode ?? 0, headers: response.headers, body: await text(response) };
}

export async function forAll<T>(items: T[], check: (item: T) => Promise<void>): Promise<void> {
  await Promise.all(items.map(check));
}

export const apiTarget = targetSchema.parse({
  id: "flash",
  type: "openai-compat",
  baseUrl: "https://api.deepseek.com",
  apiKeyEnv: "MY_PROVIDER",
  model: "deepseek-flash",
  maxTokens: 500,
  messages: [{ role: "user", content: "{{question}}" }],
});

export const judge = graderSchema.parse({
  type: "llm-judge",
  mode: "pairwise",
  against: "reference",
  judge: { baseUrl: "https://api.deepseek.com", apiKeyEnv: "JUDGE_PROVIDER", model: "deepseek-v4-pro", maxTokens: 50 },
});

/** Stores a run with an attempt for each mark of each case: `+` passed, `-` did not. */
export function addRun(
  store: Store,
  cases: Record<string, string>,
  {
    finished = true,
    attempt = {},
    ...fields
  }: Partial<NewRun> & { finished?: boolean; attempt?: Partial<NewAttempt> } = {},
): number {
  const k = Math.max(...Object.values(cases).map((marks) => marks.length), 1);
  const runId = createRun(store, {
    suiteName: "mock",
    suiteHash: "s",
    target: apiTarget,
    graders: [graderSchema.parse({ type: "contains" })],
    gradersHash: "g",
    cases: Object.keys(cases).map((id) => ({ id, tags: [], input: { question: id }, expected: { contains: ["yes"] } })),
    pricing: loadPricing(),
    k,
    label: null,
    maxCostNusd: null,
    baselineRunId: null,
    startedAt: AT,
    ...fields,
  });
  for (const [caseId, marks] of Object.entries(cases)) {
    for (const [attemptIndex, mark] of [...marks].entries()) {
      const passed = mark === "+";
      saveAttempt(store, {
        runId,
        caseId,
        attemptIndex,
        status: "ok",
        error: null,
        passed,
        request: { messages: [{ role: "user", content: `attempt ${attemptIndex}` }] },
        output: { text: passed ? "yes" : "no", latencyMs: 5 },
        outputFiles: null,
        responseCacheHit: false,
        costNusd: 20,
        spentNusd: 10,
        isPeak: false,
        startedAt: AT,
        grades: [{ graderIndex: 0, type: "contains", passed, score: null, details: {} }],
        judgeCalls: [],
        ...attempt,
      });
    }
  }
  if (finished) finishRun(store, runId, null, new Date(AT.getTime() + 60_000));
  return runId;
}
