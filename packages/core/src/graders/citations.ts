import { z } from "zod";

import { normalizePath } from "../contracts.ts";
import type { Grade, Grader } from "../contracts.ts";
import { readJson, validate } from "../read-file.ts";

/** File to number of lines. */
export type Manifest = Map<string, number>;

const leavesFolder = (path: string) => path.split("/").includes("..");

const manifestSchema = z.record(z.string().min(1), z.number().int().min(0)).transform((lines, context) => {
  const entries = Object.entries(lines).map(([path, count]) => [normalizePath(path), count] as const);
  const manifest: Manifest = new Map(entries);
  if (manifest.size < entries.length) context.addIssue({ code: "custom", message: "A file is listed twice" });
  if (entries.some(([path]) => leavesFolder(path))) {
    context.addIssue({ code: "custom", message: "A path must not contain .." });
  }
  return manifest;
});

/** Reads the `manifest` of a `citations` grader. The path is absolute; in the suite it is relative to the suite file. */
export function loadManifest(path: string): Manifest {
  return validate(manifestSchema, readJson(path), path);
}

const MAX_WRONG = 20;
const MAX_QUOTE = 200;

/*
 * In three steps, because one expression for all would need quadratic time for a hostile text. A path can have brackets of its own:
 * `[app/[id]/page.tsx:10]`.
 */
const BRACKETS = /\[((?!\[)(?:[^[\]\n]|\[[^[\]\n]*\])+)\]/g;
/** With `s`, because without it `.` stops at a carriage return, and the search starts again at every colon. */
const PATH_AND_LINES = /^(.+?):\s*(L?\d.*)$/s;
/** `10`, `10-20` or `L10-L20`, also with the dash that some models write. */
const LINES = /^L?(\d+)(?:\s*[-–]\s*L?(\d+))?$/;

/** Every citation has to be a place that exists, and there have to be enough of them. */
export function gradeCitations(
  grader: Extract<Grader, { type: "citations" }>,
  text: string,
  manifest: Manifest,
): Grade {
  const citations = [...text.matchAll(BRACKETS)].flatMap(({ 0: citation, 1: inside = "", index }) => {
    const [, written = "", lines = ""] = PATH_AND_LINES.exec(inside.trim()) ?? [];
    const path = normalizePath(written.trim());
    // Directly after a word it is more often a part of code: `list[self.start:10]`.
    const isCode = /[\w)]/.test(text[index - 1] ?? "");
    if (!manifest.has(path) && (isCode || !looksLikePlace(path, lines))) return [];
    return [{ citation: citation.slice(0, MAX_QUOTE), problem: problemOf(path, lines, manifest) }];
  });
  const wrong = citations.filter(({ problem }) => problem !== null);
  return {
    type: grader.type,
    passed: wrong.length === 0 && citations.length >= grader.minCitations,
    score: null,
    details: {
      citations: citations.length,
      minCitations: grader.minCitations,
      wrongCount: wrong.length,
      wrong: wrong.slice(0, MAX_WRONG),
    },
  };
}

/** For a file that does not exist. Not a time, an address with a port, `[http://localhost:3000]` or `[v1.2: 3 changes]`. */
function looksLikePlace(path: string, lines: string): boolean {
  return /[./]/.test(path) && /\p{L}/u.test(path) && !/\s|:\/\//.test(path) && /^[L\d\s,–-]+$/.test(lines);
}

function problemOf(path: string, lines: string, manifest: Manifest): string | null {
  if (leavesFolder(path)) return "the path contains ..";
  const count = manifest.get(path);
  if (count === undefined) return "there is no such file";
  const [range, from, to = from] = LINES.exec(lines) ?? [];
  if (range === undefined) return "the lines are not written as 10, 10-20 or L10-L20";
  const [first, last] = [Number(from), Number(to)];
  if (first < 1) return "lines are counted from 1";
  if (first > last) return "the range is the wrong way round";
  return last > count ? `the file has ${count} lines` : null;
}
