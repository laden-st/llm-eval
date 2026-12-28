import { runInNewContext } from "node:vm";

import { z } from "zod";

import type { Expected, Grade, Grader, TargetOutput } from "../contracts.ts";
import { distinctFiles } from "./retrieval.ts";

/** A pattern can come from a dataset, and one like `^(a+)+$` would never end. */
const PATTERN_LIMIT_MS = 250;
const MAX_ERRORS = 20;

export type DeterministicGrader = Extract<
  Grader,
  {
    type:
      | "exact"
      | "contains"
      | "regex"
      | "json-schema"
      | "max-latency-ms"
      | "max-cost-usd"
      | "max-tokens"
      | "must-include-files"
      | "must-exclude-files";
  }
>;

export interface Graded {
  output: TargetOutput;
  /** From `rankedFiles()`; `null` if the target has no `files`. */
  files: string[] | null;
  /** At the peak price, see `callCost()`; `null` if the API did not report its tokens. */
  costNusd: number | null;
}

export function gradeDeterministic(grader: DeterministicGrader, answer: Graded, expected: Expected): Grade {
  const { passed, ...details } = check(grader, answer, expected);
  return { type: grader.type, passed, score: null, details };
}

function check(
  grader: DeterministicGrader,
  { output, files, costNusd }: Graded,
  expected: Expected,
): { passed: boolean; [detail: string]: unknown } {
  switch (grader.type) {
    case "exact":
      return { passed: output.text === needed(expected.text) };
    case "contains": {
      const missing = needed(expected.contains).filter((part) => !output.text.includes(part));
      return { passed: missing.length === 0, missing };
    }
    case "regex": {
      const source = needed(expected.regex);
      return limited(() => ({ passed: new RegExp(source).test(output.text) }));
    }
    case "json-schema":
      return checkSchema(needed(grader.schema ?? expected.jsonSchema), output.json);
    case "max-latency-ms":
      return { passed: output.latencyMs <= grader.max, latencyMs: output.latencyMs, max: grader.max };
    case "max-cost-usd":
      if (costNusd === null) return { passed: false, error: "The cost is unknown: the API did not report its tokens" };
      // Rounded, because 0.001248 * 1e9 is not exactly 1248000.
      return { passed: costNusd <= Math.round(grader.max * 1e9), costUsd: costNusd / 1e9, max: grader.max };
    case "max-tokens": {
      if (!output.usage) return { passed: false, error: "The API did not report its tokens" };
      // Cache hits are a part of the first and reasoning tokens a part of the second.
      const tokens = output.usage.promptTokens + output.usage.completionTokens;
      return { passed: tokens <= grader.max, tokens, max: grader.max };
    }
    case "must-include-files": {
      const found = distinctFiles(needed(files), grader.k);
      const missing = needed(expected.mustIncludeFiles).filter((file) => !found.includes(file));
      return { passed: missing.length === 0, missing };
    }
    case "must-exclude-files": {
      const found = distinctFiles(needed(files), grader.k);
      const forbidden = needed(expected.mustExcludeFiles).filter((file) => found.includes(file));
      return { passed: forbidden.length === 0, forbidden };
    }
  }
}

/** The loader has refused every suite where this is missing. A grader must not guess then. */
function needed<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("A grader ran without what it needs");
  return value;
}

function checkSchema(schema: Record<string, unknown>, json: unknown): { passed: boolean; [detail: string]: unknown } {
  if (json === undefined) return { passed: false, error: "The answer is not JSON" };
  const validator = z.fromJSONSchema(schema);
  return limited(() => {
    const { error } = validator.safeParse(json);
    const errors = (error?.issues ?? []).slice(0, MAX_ERRORS).map(({ path, message }) => ({
      path: z.core.toDotPath(path) || "(root)",
      message,
    }));
    return { passed: error === undefined, errors };
  });
}

/** Runs a check with a time limit. Only `vm` can stop a regular expression from outside, also one that is called from there. */
function limited<T extends { passed: boolean }>(run: () => T): T | { passed: false; error: string } {
  try {
    return runInNewContext("run()", { run }, { timeout: PATTERN_LIMIT_MS }) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
      return { passed: false, error: `The pattern did not come to an end within ${PATTERN_LIMIT_MS} ms` };
    }
    // A pattern with many groups can use up the stack on a long text.
    if (error instanceof RangeError) return { passed: false, error: "The answer is too long for the pattern" };
    throw error;
  }
}
