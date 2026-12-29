import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { z } from "zod";

import { hashOf } from "../canonical.ts";
import { normalizePath, targetOutputSchema } from "../contracts.ts";
import type { Case, Grader, Target, TargetOutput } from "../contracts.ts";
import { insert } from "./insert.ts";
import type { Store } from "./insert.ts";

type Judge = Extract<Grader, { type: "llm-judge" }>["judge"];

/** Raise it when the meaning of a key or of a stored answer changes. Old entries are then not found any more. */
const FORMAT = 1;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Fields of a target that are not in the key. Templates are in it as they were sent, `files` is applied after the lookup,
 * and limits and the name of the variable with the key do not change an answer. Everything else counts, so a parameter that
 * is added later cannot be forgotten here.
 */
const NOT_IN_KEY: Record<Target["type"], string[]> = {
  "openai-compat": ["messages", "apiKeyEnv", "timeoutMs"],
  cli: ["args", "commands", "files", "timeoutMs", "maxOutputBytes"],
  mcp: ["arguments", "files", "apiKeyEnv", "timeoutMs"],
};

export interface CacheableCall {
  /** The folder of the suite, which `cwd` is relative to. */
  dir: string;
  input: Case["input"];
  /** What is sent, with all placeholders filled: messages, arguments of the program, or arguments of the tool. */
  sent: unknown;
  /** Without it, every repeat would get the first answer. */
  attemptIndex: number;
}

/** `null` if the answer must not be cached: a program or a server without `targetRevision` can change without a trace. */
export function responseCacheKey(target: Target, { dir, input, sent, attemptIndex }: CacheableCall): string | null {
  if (target.type !== "openai-compat" && target.targetRevision === undefined) return null;
  const parameters = Object.fromEntries(
    Object.entries(target).filter(([field]) => !NOT_IN_KEY[target.type].includes(field)),
  );
  if ("cwd" in target) parameters["cwd"] = normalizePath(resolve(dir, target.cwd));
  return hashOf({ format: FORMAT, parameters, sent: hashOf(sent), input: hashOf(input), attemptIndex });
}

/**
 * The key of a judge call: its settings, except those that do not change an answer, and its prompt before the nonce is put in. With
 * the nonce, no call would ever be found again. Without `attemptIndex`: the same answer gets the same verdict.
 */
export function judgeCacheKey({ apiKeyEnv: _key, timeoutMs: _timeout, ...parameters }: Judge, prompt: unknown): string {
  return hashOf({ format: FORMAT, judge: parameters, sent: hashOf(prompt) });
}

const storedOutput = z
  .string()
  .transform((text, context) => {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      context.addIssue({ code: "custom", message: "Not valid JSON" });
      return z.NEVER;
    }
  })
  .pipe(targetOutputSchema);

export interface CachedResponse {
  output: TargetOutput;
  /** What the answer cost at the peak price when it was made. */
  costNusd: number | null;
}

/**
 * `null` if there is no entry that can be used. One that is older than 7 days cannot, because the model behind the same name can be
 * another one by now. Neither can one from the future (the clock was wrong) or one that does not have the shape of an answer.
 */
export function readCachedResponse(db: DatabaseSync, key: string, now: Date): CachedResponse | null {
  const row = db.prepare("SELECT output_json, cost_nusd, created_at FROM response_cache WHERE key = ?").get(key) as
    | { output_json: string; cost_nusd: number | null; created_at: string }
    | undefined;
  if (!row) return null;
  const age = now.getTime() - Date.parse(row.created_at);
  // In this way round, a time that cannot be read (NaN) is not young enough either.
  if (!(age >= 0 && age <= MAX_AGE_MS)) return null;
  const { success, data } = storedOutput.safeParse(row.output_json);
  return success ? { output: data, costNusd: row.cost_nusd } : null;
}

/** Replaces an older entry with the same key. */
export function writeCachedResponse(store: Store, key: string, response: CachedResponse, now: Date): void {
  insert(store, "INSERT OR REPLACE", "response_cache", {
    key,
    output_json: response.output,
    cost_nusd: response.costNusd,
    created_at: now,
  });
}
