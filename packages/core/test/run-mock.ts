import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { apiKeyNames, createRedactor, loadSuite, readRun, runSuite } from "../src/index.ts";
import type { LoadedSuite, RunOptions, StoredRun, Store } from "../src/index.ts";
import { apiTarget, folderWith, openForTest } from "./helpers.ts";
import { bodyOf, KEY, listen } from "./mcp-mock.ts";

/** A Monday. The peak is from 01:00 to 04:00 and from 06:00 to 10:00 UTC. */
export const OFF_PEAK = new Date("2026-12-28T12:00:00Z");
export const PEAK = new Date("2026-12-28T02:00:00Z");
export const TARGET_MODEL = "deepseek-flash";
export const JUDGE_MODEL = "deepseek-v4-pro";

export interface Asked {
  model: string;
  messages: { role: string; content: string }[];
  bytes: number;
}

/** The text of an answer, the status of a refusal, or `null` for an answer that never comes. */
export type Reply = (asked: Asked, count: number) => string | number | null;

export const USAGE = { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 40 };

/** One chat API for the target and the judge. `count` is the number of this request, from 1. */
export async function chatApi(t: TestContext, reply: Reply, usage: object = USAGE) {
  const asked: Asked[] = [];
  const answer = async (request: IncomingMessage, response: ServerResponse) => {
    const body = await bodyOf(request);
    const one = { ...(JSON.parse(body) as Asked), bytes: Buffer.byteLength(body) };
    asked.push(one);
    const said = reply(one, asked.length);
    if (said === null) return;
    if (typeof said === "number") response.writeHead(said).end(`refused for ${KEY}`);
    else {
      const choices = [{ finish_reason: "stop", message: { content: said } }];
      response.writeHead(200).end(JSON.stringify({ model: one.model, choices, usage }));
    }
  };
  const baseUrl = await listen(t, (request, response) => void answer(request, response));
  return {
    baseUrl,
    asked,
    askedBy: (model: string) => asked.filter((one) => one.model === model),
  };
}

export const judgeOf = (baseUrl: string) => ({
  baseUrl,
  apiKeyEnv: "DEEPSEEK_API_KEY",
  model: JUDGE_MODEL,
  maxTokens: 50,
  timeoutMs: 10_000,
});

export const env = { ...process.env, DEEPSEEK_API_KEY: KEY };

/** Loads a suite as from a file. By default, it asks a chat API about `count` cases. */
export function suiteOf(t: TestContext, baseUrl: string, fields: object = {}, count = 2): LoadedSuite {
  const suite = {
    name: "mock",
    targets: [{ ...apiTarget, baseUrl, timeoutMs: 10_000 }],
    graders: [{ type: "contains" }],
    cases: Array.from({ length: count }, (_, index) => ({
      id: `case-${index}`,
      input: { question: `question ${index}` },
      expected: { contains: ["yes"], reference: "the reference" },
    })),
    ...fields,
  };
  return loadSuite(join(folderWith(t, { "suite.yaml": suite }), "suite.yaml"));
}

export function storeFor(t: TestContext, loaded: LoadedSuite): Store {
  return { db: openForTest(t), redact: createRedactor(env, apiKeyNames(loaded.suite)) };
}

export function readBack(store: Store, runId: number): StoredRun {
  const run = readRun(store.db, runId);
  assert.ok(run);
  return run;
}

/** Runs a suite off-peak and without the random wait before a retry, and reads the run from the database. */
export async function start(loaded: LoadedSuite, store: Store, options: Partial<RunOptions> = {}) {
  const warnings: string[] = [];
  const result = await runSuite(loaded, store, {
    root: loaded.dir,
    env,
    now: () => OFF_PEAK,
    random: () => 0,
    warn: (message) => warnings.push(message),
    ...options,
  });
  const run = readBack(store, result.runId);
  assert.equal(run.status, result.stopReason === null ? "completed" : "incomplete");
  assert.equal(run.stopReason, result.stopReason);
  return { ...result, run, warnings, attempts: run.cases.flatMap(({ attempts }) => attempts) };
}
