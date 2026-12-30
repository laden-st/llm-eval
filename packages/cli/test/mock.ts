import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import { openDatabase, readRun } from "@llm-eval/core";
import type { StoredRun } from "@llm-eval/core";

const PROGRAM = join(import.meta.dirname, "..", "src", "index.ts");
const PRELOAD = pathToFileURL(join(import.meta.dirname, "preload.ts")).href;

export const KEY = "sk-test-secret-123456";
/** A Monday. The peak is from 01:00 to 04:00 and from 06:00 to 10:00 UTC. */
export const OFF_PEAK = "2026-12-28T12:00:00Z";
export const PEAK = "2026-12-28T02:00:00Z";
export const CASES = 24;
/** All programs of a test have one clock, because an entry of the response cache from the future is not used. */
const LOADED_AT = Date.now();

/** What the API is asked: which version of the prompt, which case, and how often it was asked before. */
export interface Asked {
  version: string;
  index: number;
  before: number;
}

/** The text of an answer, the status of a refusal, or `null` for an answer that never comes. */
export type Reply = (asked: Asked) => string | number | null;

/** For each answer: 40 * 6 + 60 * 300 + 10 * 1200 nUSD at peak, and half of it off-peak. */
export const COST_NUSD = 30_240;
const USAGE = { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 40 };

/** The ports from 1024 on that `fetch` refuses with "bad port". Depending on its settings, Windows gives them to servers too. */
const REFUSED_BY_FETCH = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

/** Listens on a free port that `fetch` can ask. */
async function listenOnFreePort(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  if (!REFUSED_BY_FETCH.has(port)) return port;
  server.close();
  await once(server, "close");
  return listenOnFreePort(server);
}

/** A chat API for the target and the judge, which always says "tie". */
export async function chatApi(t: TestContext, reply: Reply) {
  const asked: Asked[] = [];
  const judged = { count: 0 };
  const server = createServer((request, response) => {
    const answer = async () => {
      const body = await text(request);
      const { model, messages } = JSON.parse(body) as { model: string; messages: { content: string }[] };
      const send = (content: string) => {
        const choices = [{ finish_reason: "stop", message: { content } }];
        response.end(JSON.stringify({ model, choices, usage: USAGE }));
      };
      if (model === "deepseek-v4-pro") {
        judged.count += 1;
        send(JSON.stringify({ better: "tie" }));
        return;
      }
      const version = messages[0]?.content ?? "";
      const index = Number(/\d+/.exec(messages[1]?.content ?? "")?.[0]);
      const before = asked.filter((one) => one.version === version && one.index === index).length;
      const one = { version, index, before };
      asked.push(one);
      const said = reply(one);
      if (typeof said === "string") send(said);
      else if (said !== null) response.writeHead(said).end(`refused for ${KEY}`);
    };
    void answer();
  });
  const port = await listenOnFreePort(server);
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { baseUrl: `http://127.0.0.1:${port}`, asked, judged };
}

/** Two versions of a suite with 24 cases, `v1.yaml` and `v2.yaml`: the same but for the system prompt. JSON is YAML too. */
export function suiteFolder(t: TestContext, baseUrl: string, fields: object = {}): string {
  const folder = tempFolder(t);
  const cases = Array.from({ length: CASES }, (_, index) => ({
    id: `case-${String(index).padStart(2, "0")}`,
    tags: [KEY],
    input: { question: `question ${index}, my key is ${KEY}` },
    expected: { contains: ["yes"], reference: "yes, the reference" },
  }));
  writeFileSync(join(folder, "cases.json"), JSON.stringify(cases));
  const api = { baseUrl, apiKeyEnv: "DEEPSEEK_API_KEY", timeoutMs: 10_000 };
  for (const version of ["v1", "v2"]) {
    const suite = {
      name: "mock suite",
      dataset: "cases.json",
      k: 3,
      targets: [
        {
          ...api,
          id: "flash",
          type: "openai-compat",
          model: "deepseek-flash",
          maxTokens: 500,
          messages: [
            { role: "system", content: version },
            { role: "user", content: "{{question}}" },
          ],
        },
      ],
      graders: [{ type: "contains" }],
      ...fields,
    };
    writeFileSync(join(folder, `${version}.yaml`), JSON.stringify(suite));
  }
  return folder;
}

export const judgeIn = (baseUrl: string) => ({
  type: "llm-judge",
  mode: "pairwise",
  against: "reference",
  judge: { baseUrl, apiKeyEnv: "DEEPSEEK_API_KEY", model: "deepseek-v4-pro", maxTokens: 50, timeoutMs: 10_000 },
});

/** The programs that were started in each folder. */
const started = new Map<string, ChildProcess[]>();

/** A folder that is removed after the test. Programs that a failed test has left there are ended before: they would block it. */
export function tempFolder(t: TestContext): string {
  const folder = mkdtempSync(join(tmpdir(), "llm-eval-cli-"));
  t.after(async () => {
    await Promise.all((started.get(folder) ?? []).map(end));
    rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return folder;
}

async function end(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill();
  await exited;
}

export interface Ended {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface StartOptions {
  now?: string;
  env?: Record<string, string>;
}

/** Starts the real program in `folder`. */
export function start(folder: string, args: string[], { now = OFF_PEAK, env = {} }: StartOptions = {}) {
  const child: ChildProcess = spawn(process.execPath, ["--import", PRELOAD, PROGRAM, ...args], {
    cwd: folder,
    env: { ...process.env, DEEPSEEK_API_KEY: KEY, TEST_CLOCK_SHIFT_MS: String(Date.parse(now) - LOADED_AT), ...env },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  started.set(folder, [...(started.get(folder) ?? []), child]);
  assert.ok(child.stdout && child.stderr);
  const ended = Promise.all([once(child, "exit"), text(child.stdout), text(child.stderr)]).then(
    ([[code], stdout, stderr]): Ended => ({ code: code as number | null, stdout, stderr }),
  );
  return { child, ended };
}

/** Runs the program to its end. No output of any command may have the key or a control character. */
export async function llmEval(folder: string, args: string[], options?: StartOptions): Promise<Ended> {
  const ended = await start(folder, args, options).ended;
  for (const output of [ended.stdout, ended.stderr]) {
    assert.ok(!output.includes(KEY), `the key is in the output of ${args[0]}`);
    assert.doesNotMatch(output.replaceAll("\n", ""), /[\p{Cc}\p{Bidi_Control}]/u, `the output of ${args[0]}`);
  }
  return ended;
}

/** Reads a run from the database of the folder. */
export function storedRun(folder: string, id: number): StoredRun {
  const db = openDatabase(join(folder, ".llm-eval", "llm-eval.db"));
  try {
    const run = readRun(db, id);
    assert.ok(run, `run ${id}`);
    return run;
  } finally {
    db.close();
  }
}
