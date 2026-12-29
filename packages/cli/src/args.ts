import { parseArgs } from "node:util";
import type { ParseArgsOptionsConfig } from "node:util";

import { ConfigError } from "@llm-eval/core";

const DEFAULT_PORT = 4173;

export const USAGE = `Usage: llm-eval <command>

  estimate <suite>   The most that a run can cost. Nothing is asked.
      --target <id>  --k <n>  --baseline <id|latest>  --max-cost <usd>
  run <suite>        Runs a suite, stores the run and shows it.
      --target <id>  --k <n>  --baseline <id|latest>  --max-cost <usd>  --concurrency <n>  --label <text>
      --require-off-peak  --no-cache  --fail-on-regression
  compare <a> <b>    Run b against run a, case by case.
      --format terminal|markdown|json  --fail-on-regression
  export <run>       A stored run as a document.
      --format terminal|markdown|json  --against <id>
  serve              Shows the stored runs in a browser, on this machine only. Ctrl+C stops it.
      --port <n> (default: ${DEFAULT_PORT}, 0 takes any free one)

All of them take --root <dir> (default: this directory) and --db <file> (default: <root>/.llm-eval/llm-eval.db).

Exit codes: 0 done, 1 regression (only with --fail-on-regression), 2 wrong arguments, suite or dataset,
3 no verdict, 130 interrupted.
`;

export type Format = "terminal" | "markdown" | "json";
const FORMATS: readonly string[] = ["terminal", "markdown", "json"] satisfies Format[];

export interface Place {
  root: string | undefined;
  db: string | undefined;
}

export interface PlanArgs extends Place {
  suite: string;
  target: string | undefined;
  k: number | undefined;
  baseline: number | "latest" | null;
  maxCostNusd: number | null;
}

export interface RunArgs extends PlanArgs {
  concurrency: number | undefined;
  label: string | null;
  requireOffPeak: boolean;
  readCache: boolean;
  failOnRegression: boolean;
}

export interface CompareArgs extends Place {
  a: number;
  b: number;
  format: Format;
  failOnRegression: boolean;
}

export interface ExportArgs extends Place {
  run: number;
  format: Format;
  against: number | null;
}

export interface ServeArgs extends Place {
  port: number;
}

const text = { type: "string" } as const;
const flag = { type: "boolean" } as const;
const PLACE = { root: text, db: text };
const PLAN = { ...PLACE, target: text, k: text, baseline: text, "max-cost": text };

export function parseEstimate(args: string[]): PlanArgs {
  const { values, positionals } = parse(args, PLAN, ["suite"]);
  return planOf(values, positionals);
}

export function parseRun(args: string[]): RunArgs {
  const { values, positionals } = parse(
    args,
    {
      ...PLAN,
      concurrency: text,
      label: text,
      "require-off-peak": flag,
      "no-cache": flag,
      "fail-on-regression": flag,
    },
    ["suite"],
  );
  const plan = planOf(values, positionals);
  const failOnRegression = values["fail-on-regression"] ?? false;
  if (failOnRegression && plan.baseline === null) throw new ConfigError("--fail-on-regression needs --baseline");
  return {
    ...plan,
    concurrency: optional(values.concurrency, (value) => parseWhole("--concurrency", value)),
    label: values.label ?? null,
    requireOffPeak: values["require-off-peak"] ?? false,
    readCache: !(values["no-cache"] ?? false),
    failOnRegression,
  };
}

export function parseCompare(args: string[]): CompareArgs {
  const { values, positionals } = parse(args, { ...PLACE, format: text, "fail-on-regression": flag }, ["a", "b"]);
  const [a = "", b = ""] = positionals;
  return {
    ...placeOf(values),
    a: parseWhole("<a>", a),
    b: parseWhole("<b>", b),
    format: parseFormat(values.format),
    failOnRegression: values["fail-on-regression"] ?? false,
  };
}

export function parseExport(args: string[]): ExportArgs {
  const { values, positionals } = parse(args, { ...PLACE, format: text, against: text }, ["run"]);
  return {
    ...placeOf(values),
    run: parseWhole("<run>", positionals[0] ?? ""),
    format: parseFormat(values.format),
    against: optional(values.against, (value) => parseWhole("--against", value)) ?? null,
  };
}

export function parseServe(args: string[]): ServeArgs {
  const { values } = parse(args, { ...PLACE, port: text }, []);
  return { ...placeOf(values), port: optional(values.port, parsePort) ?? DEFAULT_PORT };
}

/** Knows every flag of a command, and wants exactly the arguments in `names`. */
function parse<T extends ParseArgsOptionsConfig>(args: string[], options: T, names: string[]) {
  const parsed = parseStrictly(args, options);
  if (parsed.positionals.length !== names.length) {
    const wanted = names.map((name) => `<${name}>`).join(" ") || "only flags";
    throw new ConfigError(`Expected ${wanted}, got ${parsed.positionals.length} arguments. See llm-eval --help`);
  }
  return parsed;
}

function parseStrictly<T extends ParseArgsOptionsConfig>(args: string[], options: T) {
  try {
    return parseArgs({ args, options, allowPositionals: true, strict: true });
  } catch (error) {
    if (!String((error as NodeJS.ErrnoException).code).startsWith("ERR_PARSE_ARGS_")) throw error;
    throw new ConfigError((error as Error).message, { cause: error });
  }
}

interface PlanValues extends Partial<Place> {
  target?: string | undefined;
  k?: string | undefined;
  baseline?: string | undefined;
  "max-cost"?: string | undefined;
}

function planOf(values: PlanValues, [suite = ""]: string[]): PlanArgs {
  return {
    ...placeOf(values),
    suite,
    target: values.target,
    k: optional(values.k, (value) => parseWhole("--k", value)),
    baseline:
      optional(values.baseline, (value) => (value === "latest" ? value : parseWhole("--baseline", value))) ?? null,
    maxCostNusd: optional(values["max-cost"], parseUsd) ?? null,
  };
}

function placeOf({ root, db }: Partial<Place>): Place {
  return { root, db };
}

function optional<T>(value: string | undefined, read: (value: string) => T): T | undefined {
  return value === undefined ? undefined : read(value);
}

function parseWhole(name: string, value: string): number {
  const number = /^\d+$/.test(value) ? Number(value) : 0;
  if (Number.isSafeInteger(number) && number >= 1) return number;
  throw new ConfigError(`${name} must be a whole number from 1, not "${value}"`);
}

function parsePort(value: string): number {
  if (/^\d{1,5}$/.test(value) && Number(value) <= 65_535) return Number(value);
  throw new ConfigError(`--port must be a whole number from 0 to 65535, not "${value}"`);
}

function parseFormat(value = "terminal"): Format {
  if (FORMATS.includes(value)) return value as Format;
  throw new ConfigError(`--format must be one of ${FORMATS.join(", ")}, not "${value}"`);
}

/** USD to whole nUSD. Read digit by digit: 0.07 * 1e9 is not a whole number. */
export function parseUsd(value: string): number {
  const [, whole, fraction = ""] = /^(\d+)(?:\.(\d{1,9}))?$/.exec(value) ?? [];
  if (whole === undefined) {
    throw new ConfigError(
      `--max-cost must be an amount in USD with at most nine decimals, such as 0.25, not "${value}"`,
    );
  }
  const nusd = BigInt(whole + fraction.padEnd(9, "0"));
  if (nusd > BigInt(Number.MAX_SAFE_INTEGER)) throw new ConfigError(`--max-cost is too large: ${value}`);
  return Number(nusd);
}
