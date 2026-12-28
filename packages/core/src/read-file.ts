import { readFileSync } from "node:fs";

import { parseDocument } from "yaml";
import { z } from "zod";

import { canonicalJson } from "./canonical.ts";
import { ConfigError, normalizePath } from "./contracts.ts";

/*
 * A file can hold a secret in the wrong place, and the redactor is made only after the suite was read. So the messages here
 * name the file, the line and the kind of the mistake, and do not quote the text, as the parsers do.
 */

export function readText(path: string): string {
  try {
    // PowerShell writes a byte order mark, and JSON.parse does not accept it.
    return readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  } catch (error) {
    throw new ConfigError(`Cannot read ${normalizePath(path)}: ${(error as NodeJS.ErrnoException).code}`);
  }
}

export function readJson(path: string): unknown {
  return parseJson(readText(path), normalizePath(path));
}

export function parseJson(text: string, place: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    // `Unexpected token '}', ..."a piece of the file"... is not valid JSON`
    const reason = (error as Error).message.replace(/(?:^|, )(?:\.\.\.)?".*$/s, "");
    throw new ConfigError(`${place}: not valid JSON${reason && ` (${reason})`}`);
  }
}

export function readYaml(path: string): unknown {
  const document = parseDocument(readText(path));
  // A warning means that something was read in another way than it was written, for example an unknown tag.
  const problem = document.errors[0] ?? document.warnings[0];
  if (problem) {
    const reason = problem.code.toLowerCase().replaceAll("_", " ");
    throw new ConfigError(
      `${normalizePath(path)}, line ${problem.linePos?.[0].line ?? "?"}: not valid YAML (${reason})`,
    );
  }
  if (document.contents === null) throw new ConfigError(`${normalizePath(path)}: the file is empty`);
  try {
    const data: unknown = document.toJS();
    canonicalJson(data);
    return data;
  } catch {
    const reason = "an alias without an anchor or inside itself, .nan or .inf";
    throw new ConfigError(`${normalizePath(path)}: it has a value that JSON does not have: ${reason}`);
  }
}

/** Validates the content of a file. The message names the file and the place, but not the value, which could be a secret. */
export function validate<T extends z.ZodType>(schema: T, data: unknown, path: string): z.output<T> {
  const result = schema.safeParse(data);
  if (result.success) return result.data;
  const lines = result.error.issues.map((issue) => `  ${z.core.toDotPath(issue.path) || "(root)"}: ${issue.message}`);
  throw new ConfigError(`${normalizePath(path)}:\n${lines.join("\n")}`);
}
