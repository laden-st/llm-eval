import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { request } from "node:http";
import type { ClientRequest, IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";

import { watchChanges } from "../src/changes.ts";
import { addRun, ask, newStore, serve } from "./helpers.ts";

const CORE = import.meta.resolve("@llm-eval/core");

interface Client {
  sent: ClientRequest;
  response: IncomingMessage;
  /** Waits until so many events have come. */
  events(count: number): Promise<string[]>;
}

async function listen(url: string): Promise<Client> {
  const sent = request(new URL("/api/events", url), { agent: false });
  sent.end();
  const [response] = (await once(sent, "response", { signal: AbortSignal.timeout(5000) })) as [IncomingMessage];
  // It ends with an error if the connection is cut, which is what some of the tests want.
  response.on("error", () => {});
  sent.on("error", () => {});
  let received = "";
  response.setEncoding("utf8").on("data", (chunk: string) => (received += chunk));
  const events = async (count: number): Promise<string[]> => {
    const found = received.split("\n\n").slice(0, -1);
    if (found.length >= count) return found;
    await once(response, "data", { signal: AbortSignal.timeout(5000) });
    return events(count);
  };
  return { sent, response, events };
}

/** Writes from a process of its own, as `llm-eval run` in another terminal does. */
async function writeElsewhere(file: string, script: string): Promise<void> {
  const code = `import { finishRun, openDatabase, saveAttempt } from ${JSON.stringify(CORE)};
    const db = openDatabase(process.argv[1]);
    const store = { db, redact: String };
    ${script}
    db.close();`;
  await promisify(execFile)(process.execPath, ["--input-type=module", "-e", code, file]);
}

/** The timers of `watchChanges()`: how many were started, and how many of them are still running. */
function timersOf(t: TestContext) {
  const running = new Set<unknown>();
  const counts = { started: 0 };
  const { setInterval: start, clearInterval: stop } = globalThis;
  t.mock.method(globalThis, "setInterval", (work: () => void, ms: number) => {
    const timer = start(work, ms);
    if (ms === 500) {
      running.add(timer);
      counts.started += 1;
    }
    return timer;
  });
  t.mock.method(globalThis, "clearInterval", (timer: NodeJS.Timeout) => {
    running.delete(timer);
    stop(timer);
  });
  return { running, counts };
}

/** Waits for something that has no event of its own. */
async function until(done: () => boolean, what: string, deadline = performance.now() + 5000): Promise<void> {
  if (done()) return;
  assert.ok(performance.now() < deadline, what);
  await setTimeout(10);
  await until(done, what, deadline);
}

test("a run that another process writes is told as a change, and then the API has it", async (t) => {
  const store = newStore(t);
  addRun(store, { a: "" }, { finished: false });
  const { url } = await serve(t, store);
  const client = await listen(url);
  assert.equal(client.response.statusCode, 200);
  assert.equal(client.response.headers["content-type"], "text/event-stream");
  assert.equal(client.response.headers["cache-control"], "no-store");

  await writeElsewhere(
    store.file,
    `saveAttempt(store, {
      runId: 1, caseId: "a", attemptIndex: 0, status: "ok", error: null, passed: true, request: {},
      output: { text: "from the other process", latencyMs: 1 }, outputFiles: null, responseCacheHit: false, costNusd: null,
      spentNusd: null, isPeak: null, startedAt: new Date(), grades: [], judgeCalls: [],
    });
    finishRun(store, 1, null, new Date());`,
  );
  const [first] = await client.events(1);
  assert.match(first ?? "", /^event: change\ndata: \d+$/);
  assert.match((await ask(url, "/api/runs/1/cases/a")).body, /from the other process/);
  assert.match((await ask(url, "/api/runs")).body, /"status":"completed"/);
  client.sent.destroy();
});

test("nothing is told while nothing changes, and reading is no change", async (t) => {
  const store = newStore(t);
  addRun(store, { a: "+" });
  const { url } = await serve(t, store);
  const client = await listen(url);
  await ask(url, "/api/runs");
  await setTimeout(1200);
  assert.deepEqual(await client.events(0), []);
  using writer = new DatabaseSync(store.file);
  writer.exec("UPDATE runs SET label = 'x'");
  assert.equal((await client.events(1)).length, 1);
});

test("the database is only looked at while somebody listens, with one timer for all", async (t) => {
  const { running, counts } = timersOf(t);
  const store = newStore(t);
  addRun(store, { a: "+" });
  const { url } = await serve(t, store);
  assert.equal(counts.started, 0);
  const [one, two] = await Promise.all([listen(url), listen(url)]);
  assert.deepEqual([counts.started, running.size], [1, 1]);

  one.sent.destroy();
  using writer = new DatabaseSync(store.file);
  writer.exec("UPDATE runs SET label = 'x'");
  await two.events(1);
  assert.equal(running.size, 1, "the second client still listens");
  two.sent.destroy();
  await until(() => running.size === 0, "the timer goes on without a client");

  const three = await listen(url);
  assert.deepEqual([counts.started, running.size], [2, 1]);
  writer.exec("UPDATE runs SET label = 'y'");
  assert.equal((await three.events(1)).length, 1);
});

test("clients that go at once leave nothing behind", async (t) => {
  const { running } = timersOf(t);
  const rejected: unknown[] = [];
  const note = (error: unknown) => rejected.push(error);
  process.on("unhandledRejection", note);
  t.after(() => process.off("unhandledRejection", note));
  const store = newStore(t);
  addRun(store, { a: "+" });
  const { url, errors } = await serve(t, store);
  using writer = new DatabaseSync(store.file);
  const { hostname, port } = new URL(url);

  // Half of them go before the answer begins, the others with its first bytes.
  await Promise.all(
    Array.from({ length: 20 }, async (_, index) => {
      const sent = request({ hostname, port, path: "/api/events", agent: false });
      sent.on("error", () => {});
      // Not `once()`, which rejects for the error that comes with it.
      const gone = new Promise((resolve) => sent.once("close", resolve));
      sent.end();
      if (index % 2 === 0) {
        const [socket] = (await once(sent, "socket")) as [Socket];
        await once(socket, "connect");
      } else {
        await once(sent, "response");
      }
      sent.destroy();
      await gone;
    }),
  );
  writer.exec("UPDATE runs SET label = 'x'");
  await until(() => running.size === 0, "a client that has gone is still told about changes");

  const client = await listen(url);
  writer.exec("UPDATE runs SET label = 'y'");
  assert.equal((await client.events(1)).length, 1, "the next client is told all the same");
  assert.deepEqual([rejected, errors], [[], []]);
});

test("closing ends the open streams and the timer, and the database can be closed at once", async (t) => {
  const { running } = timersOf(t);
  const store = newStore(t);
  const { url, close, errors } = await serve(t, store);
  const client = await listen(url);
  const ended = new Promise((resolve) => client.response.once("close", resolve));
  assert.equal(running.size, 1);
  await close();
  assert.equal(running.size, 0);
  store.db.close();
  await ended;
  await assert.rejects(ask(url, "/api/runs"), { code: "ECONNREFUSED" });
  assert.deepEqual(errors, []);
});

test("an error while looking is told once, and the next change is found all the same", async (t) => {
  const answers = [1, 1, "broken", "broken", 1, "broken", 2];
  const statement = {
    get: () => {
      const next = answers.length > 1 ? answers.shift() : answers[0];
      if (typeof next === "string") throw new Error(next);
      return { data_version: next };
    },
  };
  const errors: unknown[] = [];
  const changes = watchChanges({ prepare: () => statement } as unknown as DatabaseSync, 5, (error) =>
    errors.push(error),
  );
  t.after(() => changes.stop());
  const { promise: told, resolve } = Promise.withResolvers<number>();
  changes.subscribe(resolve);
  assert.equal(await told, 2);
  assert.equal(errors.length, 2, "one for each row of errors");
});
