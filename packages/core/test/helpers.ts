import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";

import { openDatabase } from "../src/index.ts";

const cleanups = new WeakMap<TestContext, (() => void | Promise<void>)[]>();

/** After the test, the last one first. `t.after` starts with the first, and Windows does not delete an open file. */
export function cleanUp(t: TestContext, work: () => void | Promise<void>): void {
  const known = cleanups.get(t);
  if (known) {
    known.push(work);
    return;
  }
  const list = [work];
  cleanups.set(t, list);
  t.after(async () => {
    await list.toReversed().reduce(async (before, one) => {
      await before;
      await one();
    }, Promise.resolve());
  });
}

/** A folder that is removed after the test. */
export function tempFolder(t: TestContext): string {
  const folder = mkdtempSync(join(tmpdir(), "llm-eval-"));
  // With retries: Windows needs a moment after a process with this cwd was killed, also for its console.
  cleanUp(t, () => rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return folder;
}

/** Makes `taskkill` and `ps` impossible to find until the end of the test. */
export function hideKillTools(t: TestContext): void {
  const name = process.platform === "win32" ? "SystemRoot" : "PATH";
  const before = process.env[name];
  process.env[name] = tempFolder(t);
  cleanUp(t, () => {
    process.env[name] = before;
  });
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
