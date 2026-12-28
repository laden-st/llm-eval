import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";

import { openDatabase } from "../src/index.ts";

const cleanups = new WeakMap<TestContext, (() => void)[]>();

/** After the test, the last one first. `t.after` starts with the first, and Windows does not delete an open file. */
function cleanUp(t: TestContext, work: () => void): void {
  const known = cleanups.get(t);
  if (known) {
    known.push(work);
    return;
  }
  const list = [work];
  cleanups.set(t, list);
  t.after(() => {
    for (const one of list.toReversed()) one();
  });
}

/** A folder that is removed after the test. */
export function tempFolder(t: TestContext): string {
  const folder = mkdtempSync(join(tmpdir(), "llm-eval-"));
  cleanUp(t, () => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

/** Writes files into a new folder and returns its path. A value that is not a string is written as JSON. */
export function folderWith(t: TestContext, files: Record<string, unknown>): string {
  const folder = tempFolder(t);
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(folder, name), typeof content === "string" ? content : JSON.stringify(content));
  }
  return folder;
}

/** A database that is closed after the test. */
export function openForTest(t: TestContext, file = join(tempFolder(t), "test.db")): DatabaseSync {
  const db = openDatabase(file);
  cleanUp(t, () => {
    if (db.isOpen) db.close();
  });
  return db;
}

export const apiTarget = {
  id: "flash",
  type: "openai-compat",
  baseUrl: "https://api.deepseek.com",
  apiKeyEnv: "DEEPSEEK_API_KEY",
  model: "deepseek-flash",
  maxTokens: 500,
  messages: [{ role: "user", content: "{{question}}" }],
};

export const cliTarget = {
  id: "tool",
  type: "cli",
  program: "node",
  args: ["cli.ts", "--", "{{query}}"],
  files: { list: "hits", path: "path" },
};
