import { z } from "zod";

import { jsonSchema, pattern } from "./json-schema.ts";
import { isSecretName } from "./redact.ts";

/** A mistake of the user: wrong arguments, suite, dataset, prices or database file. The CLI prints it without a stack. */
export class ConfigError extends Error {
  override name = "ConfigError";
}

/** Paths are compared with `/` and without a leading `./`. */
export function normalizePath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
}

const name = z.string().min(1);
const count = z.number().int().min(1);
const variableName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Expected the name of a variable, not its value");
const timeoutMs = count.max(3_600_000);
const jsonObject = z.record(z.string(), z.unknown());

// Cases

// Checked after normalizing: "./" becomes an empty text, which no file would ever match.
const filePath = z.string().transform(normalizePath).pipe(name);
const fileList = z.array(filePath).refine((files) => new Set(files).size === files.length, "A file is listed twice");

const gradedRelevance = z.record(z.string().min(1), z.number().int().min(0).max(10)).transform((grades, context) => {
  const entries = Object.entries(grades).map(([path, grade]) => [normalizePath(path), grade] as const);
  if (new Set(entries.map(([path]) => path)).size < entries.length) {
    context.addIssue({ code: "custom", message: "A file is listed twice" });
  }
  if (entries.some(([path]) => path === ""))
    context.addIssue({ code: "custom", message: "Expected the path of a file" });
  return Object.fromEntries(entries);
});

const expectedFields = z.strictObject({
  text: z.string().optional(),
  contains: z.array(name).min(1).optional(),
  regex: pattern.optional(),
  jsonSchema: jsonSchema.optional(),
  reference: name.optional(),
  mustIncludeFiles: fileList.optional(),
  mustExcludeFiles: fileList.optional(),
  relevantFiles: fileList.optional(),
  gradedRelevance: gradedRelevance.optional(),
});

export type Expected = z.infer<typeof expectedFields>;

const expectedSchema = expectedFields.refine(
  sameRelevantFiles,
  "relevantFiles and the files of gradedRelevance above 0 must be the same",
);

export const caseSchema = z.strictObject({
  id: name,
  tags: z.array(name).default([]),
  input: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  expected: expectedSchema.default({}),
});

export type Case = z.infer<typeof caseSchema>;

/** The relevant files of a case with their grades; 1 for each file of `relevantFiles` without grades. */
export function relevanceOf(expected: Expected): Map<string, number> {
  if (!expected.gradedRelevance) return new Map((expected.relevantFiles ?? []).map((path) => [path, 1]));
  return new Map(Object.entries(expected.gradedRelevance).filter(([, grade]) => grade > 0));
}

function sameRelevantFiles(expected: Expected): boolean {
  if (!expected.relevantFiles || !expected.gradedRelevance) return true;
  const graded = relevanceOf(expected);
  return graded.size === expected.relevantFiles.length && expected.relevantFiles.every((path) => graded.has(path));
}

// Targets

/** A key is sent only over https or to this machine, and never stands in the address. */
const httpUrl = z.string().superRefine((text, context) => {
  const url = URL.parse(text);
  if (url === null || !(url.protocol === "https:" || (url.protocol === "http:" && isLoopback(url.hostname)))) {
    context.addIssue({ code: "custom", message: "Expected an https: URL, or http: on localhost" });
  } else if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    context.addIssue({ code: "custom", message: "A URL must not contain a user, a password, a query or a fragment" });
  }
});

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(hostname);
}

const thinking = z.enum(["enabled", "disabled"]);

/** What a request to an OpenAI-compatible API needs. Shared by the target and the judge. */
const api = {
  baseUrl: httpUrl,
  apiKeyEnv: variableName,
  model: name,
  /** With this limit, the upper bound of a request can be counted exactly up to about 9000 USD per million tokens of output. */
  maxTokens: count.max(1_000_000),
  temperature: z.number().min(0).max(2).optional(),
  topP: z.number().min(0).max(1).optional(),
  seed: z.number().int().optional(),
  reasoningEffort: name.optional(),
  timeoutMs: timeoutMs.default(120_000),
};

/** Where the ranked files are in the JSON of an answer. `list: ""` is the root array. */
const files = z.strictObject({ list: z.string(), path: name });

/** Added to the allowlist of variables that a child process gets. */
const passEnv = z
  .array(
    variableName.refine((variable) => !isSecretName(variable), "A variable with a secret-like name is not passed on"),
  )
  .default([]);

/** Any text that changes together with the program or the server, such as a commit. Without it, answers are not cached. */
const targetRevision = name.optional();

const openaiTarget = z.strictObject({
  id: name,
  type: z.literal("openai-compat"),
  ...api,
  thinking: thinking.optional(),
  messages: z.array(z.strictObject({ role: z.enum(["system", "user", "assistant"]), content: z.string() })).min(1),
  responseFormat: z.enum(["text", "json_object"]).optional(),
});

const cliTarget = z
  .strictObject({
    id: name,
    type: z.literal("cli"),
    program: name,
    cwd: name.default("."),
    args: z.array(z.string()).optional(),
    files: files.optional(),
    commands: z
      .record(name, z.strictObject({ args: z.array(z.string()), files: files.optional() }))
      .refine((commands) => Object.keys(commands).length > 0, "Expected at least one command")
      .optional(),
    passEnv,
    targetRevision,
    timeoutMs: timeoutMs.default(30_000),
    /** At most 100 MiB: the output becomes one text, and a text of Node has a limit of about 500 MiB. */
    maxOutputBytes: count.max(104_857_600).default(1_048_576),
  })
  .refine(
    (target) => (target.args === undefined) !== (target.commands === undefined),
    "Expected either args or commands",
  )
  .refine((target) => !(target.commands && target.files), "With commands, files belongs to each command");

const mcpCall = {
  id: name,
  type: z.literal("mcp"),
  tool: name,
  arguments: jsonObject.default({}),
  files: files.optional(),
  targetRevision,
  timeoutMs: timeoutMs.default(30_000),
};

const mcpStdioTarget = z.strictObject({
  ...mcpCall,
  transport: z.literal("stdio"),
  program: name,
  args: z.array(z.string()).default([]),
  cwd: name.default("."),
  passEnv,
});

const mcpHttpTarget = z.strictObject({
  ...mcpCall,
  transport: z.literal("http"),
  url: httpUrl,
  apiKeyEnv: variableName.optional(),
});

export const targetSchema = z.discriminatedUnion("type", [
  openaiTarget,
  cliTarget,
  z.discriminatedUnion("transport", [mcpStdioTarget, mcpHttpTarget]),
]);

export type Target = z.infer<typeof targetSchema>;

// Graders

/** Above 0, because with 0 the grader could never fail an attempt. */
const minScore = z.number().gt(0).max(1);
const limit = z.number().gt(0);

const judged = {
  type: z.literal("llm-judge"),
  /** `thinking` is off unless the suite says otherwise; `null` leaves the parameter out of the request. */
  judge: z.strictObject({ ...api, thinking: thinking.nullable().default("disabled") }),
  /** A longer answer is cut before the judge sees it. */
  maxAnswerBytes: count.default(32_768),
};

export const graderSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("exact") }),
  z.strictObject({ type: z.literal("contains") }),
  z.strictObject({ type: z.literal("regex") }),
  z.strictObject({ type: z.literal("json-schema"), schema: jsonSchema.optional() }),
  z.strictObject({ type: z.literal("max-latency-ms"), max: limit }),
  z.strictObject({ type: z.literal("max-cost-usd"), max: limit }),
  z.strictObject({ type: z.literal("max-tokens"), max: count }),
  z.strictObject({ type: z.literal("must-include-files"), k: count.optional() }),
  z.strictObject({ type: z.literal("must-exclude-files"), k: count.optional() }),
  z.strictObject({ type: z.enum(["recall", "precision", "hit", "ndcg"]), k: count, min: minScore.optional() }),
  z.strictObject({ type: z.literal("mrr"), min: minScore.optional() }),
  z.strictObject({
    type: z.literal("citations"),
    manifest: name,
    minCitations: z.number().int().min(0).default(1),
  }),
  z.discriminatedUnion("mode", [
    z.strictObject({
      ...judged,
      mode: z.literal("rubric"),
      criteria: z.array(name).min(1),
      min: minScore.default(1),
    }),
    z.discriminatedUnion("against", [
      z.strictObject({
        ...judged,
        mode: z.literal("pairwise"),
        against: z.literal("reference"),
        min: minScore.default(0.5),
      }),
      // No `min`: a comparison with the baseline never passes or fails an attempt.
      z.strictObject({ ...judged, mode: z.literal("pairwise"), against: z.literal("baseline") }),
    ]),
  ]),
]);

export type Grader = z.infer<typeof graderSchema>;

/** False for a grader that only measures. */
export function canFail(grader: Grader): boolean {
  switch (grader.type) {
    case "recall":
    case "precision":
    case "hit":
    case "ndcg":
    case "mrr":
      return grader.min !== undefined;
    case "llm-judge":
      return !(grader.mode === "pairwise" && grader.against === "baseline");
    default:
      return true;
  }
}

// Suite

export const suiteSchema = z
  .strictObject({
    name,
    /** `dataset`, `pricing` and `holidays` are files, relative to the suite. */
    dataset: name.optional(),
    pricing: name.optional(),
    holidays: name.optional(),
    cases: z.array(z.unknown()).optional(),
    k: count.max(100).default(1),
    targets: z.array(targetSchema).min(1),
    graders: z
      .array(graderSchema)
      .refine((graders) => graders.some(canFail), "Expected at least one grader that can fail an attempt"),
  })
  .refine((suite) => (suite.dataset === undefined) !== (suite.cases === undefined), "Expected either dataset or cases")
  .superRefine((suite, context) => {
    const ids = suite.targets.map((target) => target.id);
    // Without case, because Windows reads variables that way.
    const keyNames = new Set(apiKeyNames(suite).map((variable) => variable.toUpperCase()));
    for (const [index, target] of suite.targets.entries()) {
      if (ids.indexOf(target.id) < index) {
        const message = `Second target with the id ${target.id}`;
        context.addIssue({ code: "custom", path: ["targets", index, "id"], message });
      }
      for (const variable of "passEnv" in target ? target.passEnv : []) {
        if (!keyNames.has(variable.toUpperCase())) continue;
        const message = `${variable} holds an API key and is not passed on`;
        context.addIssue({ code: "custom", path: ["targets", index, "passEnv"], message });
      }
    }
  });

export type Suite = z.infer<typeof suiteSchema>;

/** The names of all variables that hold a key: of every target and every judge. Their values are redacted. */
export function apiKeyNames(suite: { targets: Target[]; graders: Grader[] }): string[] {
  const names = [
    ...suite.targets.map((target) => ("apiKeyEnv" in target ? target.apiKeyEnv : undefined)),
    ...suite.graders.map((grader) => (grader.type === "llm-judge" ? grader.judge.apiKeyEnv : undefined)),
  ];
  return [...new Set(names.filter((variable) => variable !== undefined))];
}

// Answers and grades

const tokens = z.number().int().min(0);

export const usageSchema = z.strictObject({
  promptTokens: tokens,
  /** 0 if the provider does not report cache hits. */
  promptCacheHitTokens: tokens,
  completionTokens: tokens,
  /** A part of `completionTokens`. */
  reasoningTokens: tokens.optional(),
});

export type Usage = z.infer<typeof usageSchema>;

/** Every string in it has passed `redact()`. */
export const targetOutputSchema = z.strictObject({
  text: z.string(),
  json: z.unknown().optional(),
  latencyMs: z.number().min(0),
  usage: usageSchema.optional(),
  responseModel: z.string().optional(),
  systemFingerprint: z.string().optional(),
  finishReason: z.string().optional(),
});

export type TargetOutput = z.infer<typeof targetOutputSchema>;

export type TargetErrorCode =
  | "timeout"
  | "output_limit"
  | "exit_code"
  | "http_status"
  | "network"
  | "blank_output"
  | "truncated"
  | "invalid_json"
  | "tool_error"
  | "aborted";

export class TargetError extends Error {
  override name = "TargetError";
  readonly code: TargetErrorCode;

  constructor(code: TargetErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface Grade {
  type: Grader["type"];
  /** `null` for a metric without a threshold. */
  passed: boolean | null;
  score: number | null;
  details: Record<string, unknown>;
}
