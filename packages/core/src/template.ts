import { ConfigError } from "./contracts.ts";
import type { Case, Target } from "./contracts.ts";

type Input = Case["input"];
type OpenaiTarget = Extract<Target, { type: "openai-compat" }>;
type CliTarget = Extract<Target, { type: "cli" }>;
type McpTarget = Extract<Target, { type: "mcp" }>;

const PLACEHOLDER = /\{\{([^{}]*)\}\}/g;
const ONLY_PLACEHOLDER = /^\{\{([^{}]*)\}\}$/;

/** What is sent for a case. It is in the key of the response cache and in the stored request. */
export function fillTarget(target: OpenaiTarget, input: Input): OpenaiTarget["messages"];
export function fillTarget(target: CliTarget, input: Input): string[];
export function fillTarget(target: McpTarget, input: Input): Record<string, unknown>;
export function fillTarget(target: Target, input: Input): unknown;
export function fillTarget(target: Target, input: Input): unknown {
  switch (target.type) {
    case "openai-compat":
      return target.messages.map(({ role, content }) => ({ role, content: fillText(content, input) }));
    case "cli":
      return commandOf(target, input).args.map((arg) => fillText(arg, input));
    case "mcp":
      return fillValue(target.arguments, input);
  }
}

/** The arguments and the place of the files that `input.command` chooses, if the target has several commands. */
export function commandOf(target: CliTarget, input: Input): Pick<CliTarget, "files"> & { args: string[] } {
  if (!target.commands) return { args: target.args ?? [], files: target.files };
  const name = input["command"];
  const command = typeof name === "string" && Object.hasOwn(target.commands, name) ? target.commands[name] : undefined;
  if (!command) throw new ConfigError(`input.command is not one of the commands`);
  return command;
}

/** In one pass, so a value that has `{{x}}` in it stays as it is. */
function fillText(template: string, input: Input): string {
  return template.replace(PLACEHOLDER, (_match, name: string) => String(valueOf(name, input)));
}

/** A text that is only one placeholder gets the value with its type: a tool can ask for a number. */
function fillValue(template: unknown, input: Input): unknown {
  if (typeof template === "string") {
    const [, name] = ONLY_PLACEHOLDER.exec(template) ?? [];
    return name === undefined ? fillText(template, input) : valueOf(name, input);
  }
  if (Array.isArray(template)) return template.map((item) => fillValue(item, input));
  if (typeof template === "object" && template !== null) {
    return Object.fromEntries(Object.entries(template).map(([key, item]) => [key, fillValue(item, input)]));
  }
  return template;
}

function valueOf(placeholder: string, input: Input): Input[string] {
  const name = placeholder.trim();
  const value = Object.hasOwn(input, name) ? input[name] : undefined;
  if (value === undefined) throw new ConfigError(`input.${name} is missing`);
  return value;
}

/** Fills every template for every case before the first call. */
export function checkTemplates(target: Target, cases: Case[]): { problems: string[]; warnings: string[] } {
  const problems = unfilledPlaces(target).map(
    (text) => `target ${target.id}: ${text} is not filled there, only in the values of arguments`,
  );
  const optionLike = new Map<string, string[]>();
  for (const { id, input } of cases) {
    try {
      const filled = fillTarget(target, input);
      if (target.type !== "cli") continue;
      for (const template of optionLikeArgs(commandOf(target, input).args, filled as string[])) {
        optionLike.set(template, [...(optionLike.get(template) ?? []), id]);
      }
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      problems.push(`case ${id}: ${error.message} (target ${target.id})`);
    }
  }
  const warnings = [...optionLike].map(
    ([template, ids]) =>
      `target ${target.id}: a value for ${template} starts with "-", and there is no "--" before it, ` +
      `so the program can take it for an option (${ids.length === 1 ? "case" : "cases"} ${ids.join(", ")})`,
  );
  return { problems, warnings };
}

/** Placeholders that would be sent as they are: the server of an `mcp` target is started once for all cases, and keys are names. */
function unfilledPlaces(target: Target): string[] {
  if (target.type !== "mcp") return [];
  const places = [...(target.transport === "stdio" ? target.args : []), ...keysOf(target.arguments)];
  return places.flatMap((text) => text.match(PLACEHOLDER) ?? []);
}

function keysOf(value: unknown): string[] {
  if (typeof value !== "object" || value === null) return [];
  const inside = Object.values(value).flatMap(keysOf);
  return Array.isArray(value) ? inside : [...Object.keys(value), ...inside];
}

/** The templates that begin with a placeholder and became something like `--db=...`. */
function optionLikeArgs(templates: string[], filled: string[]): string[] {
  const end = templates.indexOf("--");
  return templates.filter(
    (template, index) =>
      (end === -1 || index < end) && template.startsWith("{{") && filled[index]?.startsWith("-") === true,
  );
}
