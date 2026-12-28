import { dirname, extname, resolve } from "node:path";

import { z } from "zod";

import { hashOf } from "./canonical.ts";
import { caseSchema, ConfigError, normalizePath, relevanceOf, suiteSchema } from "./contracts.ts";
import type { Case, Grader, Suite } from "./contracts.ts";
import { loadPricing, priceOf } from "./pricing/snapshot.ts";
import type { Pricing } from "./pricing/snapshot.ts";
import { parseJson, readJson, readText, readYaml, validate } from "./read-file.ts";

export interface LoadedSuite {
  /** As written, with defaults. Paths in it are relative to `dir`. */
  suite: Suite;
  /** The absolute folder of the suite file, with `/`. */
  dir: string;
  cases: Case[];
  pricing: Pricing;
  suiteHash: string;
  gradersHash: string;
}

/** Reads a suite with its dataset, prices and holidays. Whatever is wrong with them is a `ConfigError`. */
export function loadSuite(file: string): LoadedSuite {
  const path = resolve(file);
  const dir = dirname(path);
  const suite = validate(suiteSchema, readYaml(path), path);
  const cases =
    suite.dataset === undefined
      ? validate(z.object({ cases: casesSchema }), suite, path).cases
      : loadDataset(resolve(dir, suite.dataset));
  const pricing = loadPricing(
    suite.pricing === undefined ? undefined : resolve(dir, suite.pricing),
    suite.holidays === undefined ? undefined : resolve(dir, suite.holidays),
  );

  const problems = suite.graders.flatMap((grader) => [
    ...cases.flatMap((one) => missingExpectation(grader, one)),
    ...missingUsage(grader, suite, pricing),
    ...missingFiles(grader, suite),
  ]);
  problems.push(...unknownCommands(suite, cases));
  if (problems.length > 0) {
    throw new ConfigError([`${normalizePath(path)}:`, ...new Set(problems)].join("\n  "));
  }

  return {
    suite,
    dir: normalizePath(dir),
    cases,
    pricing,
    suiteHash: hashOf({ ...suite, cases }),
    gradersHash: hashOf(suite.graders),
  };
}

/** Two runs compare a case only if this is the same in both. */
export function caseHash({ input, expected }: Case): string {
  return hashOf({ input, expected });
}

/** A `.json` file with an array, or a `.jsonl` file with one case on each line. */
export function loadDataset(path: string): Case[] {
  const extension = extname(path).toLowerCase();
  if (extension === ".json") return validate(casesSchema, readJson(path), path);
  if (extension !== ".jsonl") throw new ConfigError(`${normalizePath(path)}: a dataset is a .json or a .jsonl file`);
  const cases = readText(path)
    .split(/\r?\n/)
    .flatMap((line, index) =>
      line.trim() === "" ? [] : [parseJson(line, `${normalizePath(path)}, line ${index + 1}`)],
    );
  return validate(casesSchema, cases, path);
}

const casesSchema = z
  .array(caseSchema)
  .min(1)
  .superRefine((cases, context) => {
    const seen = new Set<string>();
    for (const [index, { id }] of cases.entries()) {
      if (seen.has(id)) {
        context.addIssue({ code: "custom", path: [index, "id"], message: `Second case with the id ${id}` });
      }
      seen.add(id);
    }
  });

/** A grader without its expectation would pass every answer, so this is an error and not a skipped check. */
function missingExpectation(grader: Grader, { id, expected }: Case): string[] {
  const field = neededField(grader);
  if (field === null) return [];
  if (field === "relevantFiles") {
    if (relevanceOf(expected).size > 0) return [];
    return [`case ${id}: the grader ${grader.type} needs a file in expected.relevantFiles or gradedRelevance`];
  }
  return expected[field] === undefined ? [`case ${id}: the grader ${grader.type} needs expected.${field}`] : [];
}

function neededField(grader: Grader): keyof Case["expected"] | null {
  switch (grader.type) {
    case "exact":
      return "text";
    case "contains":
      return "contains";
    case "regex":
      return "regex";
    case "json-schema":
      return grader.schema === undefined ? "jsonSchema" : null;
    case "must-include-files":
      return "mustIncludeFiles";
    case "must-exclude-files":
      return "mustExcludeFiles";
    case "recall":
    case "precision":
    case "hit":
    case "ndcg":
    case "mrr":
      return "relevantFiles";
    case "llm-judge":
      return grader.mode === "pairwise" && grader.against === "reference" ? "reference" : null;
    default:
      return null;
  }
}

/** Without the files of an answer, `must-exclude-files` would pass every answer and the others none. */
function missingFiles(grader: Grader, suite: Suite): string[] {
  const field = neededField(grader);
  if (field !== "mustIncludeFiles" && field !== "mustExcludeFiles" && field !== "relevantFiles") return [];
  return suite.targets.flatMap((target) => {
    if (target.type === "openai-compat") {
      return [`target ${target.id}: the grader ${grader.type} needs a cli or mcp target`];
    }
    const commands = target.type === "cli" && target.commands ? Object.values(target.commands) : [target];
    if (commands.every(({ files }) => files !== undefined)) return [];
    return [`target ${target.id}: the grader ${grader.type} needs files, for each command if there are several`];
  });
}

function unknownCommands(suite: Suite, cases: Case[]): string[] {
  return suite.targets.flatMap((target) => {
    if (target.type !== "cli" || !target.commands) return [];
    const names = new Set(Object.keys(target.commands));
    return cases
      .filter(({ input }) => typeof input["command"] !== "string" || !names.has(input["command"]))
      .map(({ id }) => `case ${id}: input.command is not one of the commands of the target ${target.id}`);
  });
}

/** Without a price or without token counts, nobody could say whether the limit was kept. */
function missingUsage(grader: Grader, suite: Suite, pricing: Pricing): string[] {
  if (grader.type !== "max-cost-usd" && grader.type !== "max-tokens") return [];
  return suite.targets.flatMap((target) => {
    if (target.type !== "openai-compat") {
      return [`target ${target.id}: the grader ${grader.type} needs an openai-compat target`];
    }
    if (grader.type === "max-cost-usd" && priceOf(pricing, target.model) === null) {
      return [`target ${target.id}: the grader max-cost-usd needs a price for the model ${target.model}`];
    }
    return [];
  });
}
