import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import {
  createBudget,
  estimateSuite,
  judgeRequests,
  loadPricing,
  loadSuite,
  readRun,
  requestBound,
  summarizeRun,
  sumOf,
} from "../src/index.ts";
import type { LoadedSuite, StoredAttempt } from "../src/index.ts";
import { askChat } from "../src/targets/ask.ts";
import type { AskContext } from "../src/targets/ask.ts";
import { folderWith, hideKillTools } from "./helpers.ts";
import { KEY } from "./mcp-mock.ts";
import {
  chatApi,
  env,
  JUDGE_MODEL,
  judgeOf,
  OFF_PEAK,
  PEAK,
  start,
  storeFor,
  suiteOf,
  TARGET_MODEL,
} from "./run-mock.ts";

const yes = () => "yes";
const NEXT_PEAK = new Date(PEAK.getTime() + 24 * 3_600_000);
const tie = JSON.stringify({ better: "tie" });
const rows = (
  loaded: { db: { prepare(sql: string): { get(): Record<string, unknown> | undefined } } },
  table: string,
) => loaded.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.["n"];
const statuses = (attempts: StoredAttempt[]) => attempts.map(({ status }) => status);

test("a run stores every attempt in its place, and a second one takes the answers from the cache", async (t) => {
  const api = await chatApi(t, ({ messages }) => (messages[0]?.content === "question 1" ? "no" : "yes"));
  const loaded = suiteOf(t, api.baseUrl, { k: 3 }, 5);
  const store = storeFor(t, loaded);
  const first = await start(loaded, store, { label: "first" });
  assert.deepEqual([first.stopReason, first.warnings, api.asked.length], [null, [], 15]);
  assert.deepEqual(
    first.run.cases.map(({ caseId, attempts }) => [caseId, ...attempts.map((one) => one.attemptIndex)]),
    [0, 1, 2, 3, 4].map((index) => [`case-${index}`, 0, 1, 2]),
  );
  const summary = summarizeRun(first.run);
  assert.deepEqual(summary.verdicts, { pass: 4, fail: 1, flaky: 0 });
  // deepseek-flash at peak: 40 * 6 + 60 * 300 + 10 * 1200 nUSD for each answer, and half of it off-peak.
  const [attempt] = first.attempts;
  assert.deepEqual([attempt?.costNusd, attempt?.spentNusd, attempt?.isPeak], [30_240, 15_120, false]);
  assert.equal(attempt?.usage?.promptCacheHitTokens, 40);
  assert.equal(summary.totalSpentUsd, (15 * 15_120) / 1e9);

  const second = await start(loaded, store);
  assert.equal(api.asked.length, 15);
  const again = summarizeRun(second.run);
  assert.deepEqual([again.totalCostUsd, again.totalSpentUsd], [summary.totalCostUsd, 0]);
  assert.deepEqual([again.responseCacheHitRate, again.latencyMs.answers, again.peakShare], [1, 0, null]);
  await start(loaded, store, { readCache: false, k: 1 });
  assert.equal(api.asked.length, 20, "--no-cache");
});

test("not more attempts run at the same time than asked for", async (t) => {
  const most = async (concurrency: number | undefined) => {
    let running = 0;
    let highest = 0;
    const api = await chatApi(t, yes);
    const loaded = suiteOf(t, api.baseUrl, {}, 20);
    const store = storeFor(t, loaded);
    const { fetch } = globalThis;
    const counted = t.mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
      running += 1;
      highest = Math.max(highest, running);
      return fetch(...args).finally(() => {
        running -= 1;
      });
    });
    await start(loaded, store, { concurrency });
    counted.mock.restore();
    return highest;
  };
  assert.equal(await most(1), 1);
  assert.equal(await most(undefined), 4);
  assert.equal(await most(16), 16);
});

test("wrong options, a missing key and an unknown run are refused before anything is stored or sent", async (t) => {
  const api = await chatApi(t, yes);
  const loaded = suiteOf(t, api.baseUrl);
  const store = storeFor(t, loaded);
  const refused: [object, RegExp][] = [
    [{ targetId: "x" }, /There is no target x\. The suite has: flash/],
    [{ k: 0 }, /k must be a whole number from 1 to 100/],
    [{ k: 101 }, /k must be/],
    [{ concurrency: 17 }, /concurrency must be a whole number from 1 to 16/],
    [{ concurrency: 1.5 }, /concurrency must be/],
    [{ env: {} }, /The variable DEEPSEEK_API_KEY is not set/],
    [{ baselineRunId: 7 }, /There is no run 7/],
    [{ maxCostNusd: 0.5 }, /--max-cost is not an amount in whole nUSD: 0\.5/],
    [{ maxCostNusd: -1 }, /--max-cost is not an amount/],
  ];
  await Promise.all(
    refused.map(([options, message]) =>
      assert.rejects(start(loaded, store, options), { name: "ConfigError", message }),
    ),
  );
  assert.deepEqual([rows(store, "runs"), api.asked.length], [0, 0]);
});

test("--max-cost needs a price of the target and of every judge before the first call", async (t) => {
  const api = await chatApi(t, yes);
  const only = (model: string): LoadedSuite => {
    const loaded = suiteOf(t, api.baseUrl, {
      graders: [
        { type: "contains" },
        { type: "llm-judge", mode: "pairwise", against: "reference", judge: judgeOf(api.baseUrl) },
      ],
    });
    const price = loaded.pricing.usdPerMillionTokens[model];
    assert.ok(price);
    return { ...loaded, pricing: { ...loaded.pricing, usdPerMillionTokens: { [model]: price } } };
  };
  const refuse = async (priced: string, missing: string) => {
    const loaded = only(priced);
    const store = storeFor(t, loaded);
    await assert.rejects(start(loaded, store, { maxCostNusd: 1_000_000_000 }), {
      name: "ConfigError",
      message: new RegExp(`Without a price: ${missing}$`),
    });
    assert.equal(rows(store, "runs"), 0);
  };
  await Promise.all([refuse(TARGET_MODEL, JUDGE_MODEL), refuse(JUDGE_MODEL, TARGET_MODEL)]);
  assert.equal(api.asked.length, 0);
  // Without a cap, an unknown price is no error, and the cost is unknown and not 0.
  const loaded = only(JUDGE_MODEL);
  const estimate = estimateSuite(loaded, { redact: String, at: OFF_PEAK });
  assert.deepEqual([estimate.boundNusd, estimate.unpricedModels], [null, [TARGET_MODEL]]);
  const { attempts } = await start(
    { ...loaded, suite: { ...loaded.suite, graders: [{ type: "contains" }] } },
    storeFor(t, loaded),
  );
  assert.deepEqual([attempts[0]?.costNusd, attempts[0]?.spentNusd, attempts[0]?.isPeak], [null, null, null]);
});

test("the estimate is what a run costs at worst: at peak, with every attempt and every retry", async (t) => {
  const api = await chatApi(t, () => 503);
  const loaded = suiteOf(t, api.baseUrl);
  const store = storeFor(t, loaded);
  const { redact } = store;
  const { run } = await start(loaded, store, { k: 2, now: () => PEAK });
  assert.equal(api.asked.length, 2 * 2 * 3);
  const { boundNusd } = estimateSuite(loaded, { k: 2, redact, at: OFF_PEAK });
  assert.equal(boundNusd, Math.round((summarizeRun(run).totalSpentUsd ?? Number.NaN) * 1e9));

  // With judges: one call for a rubric, two for a pair, and none against a baseline that is not there.
  const judge = judgeOf(api.baseUrl);
  const pairwise = { type: "llm-judge", mode: "pairwise", judge };
  const graders = [
    { type: "llm-judge", mode: "rubric", criteria: ["It is right"], judge },
    { ...pairwise, against: "reference" },
    { ...pairwise, against: "baseline" },
  ];
  const judged = suiteOf(t, api.baseUrl, { graders });
  const boundOf = (baselineRunId: number | null) =>
    estimateSuite(judged, { k: 2, redact, at: OFF_PEAK, baselineRunId }).boundNusd;
  const calls = (hasBaseline: boolean) =>
    judged.cases.flatMap((one) =>
      judged.suite.graders.map((grader, index) => {
        assert.ok(grader.type === "llm-judge");
        const request = judgeRequests(grader, one, { redact, hasBaseline });
        const times = [1, 2, hasBaseline ? 2 : 0][index] ?? 0;
        return 2 * 3 * times * (requestBound(request, judged.pricing, PEAK) ?? 0);
      }),
    );
  assert.equal(boundOf(null), (boundNusd ?? 0) + sumOf(calls(false)));
  assert.equal(boundOf(1), (boundNusd ?? 0) + sumOf(calls(true)));
});

// With a time limit, because the mistake that it looks for would make the run hang.
test(
  "a cost that cannot be counted ends the run and leaves no request waiting for the budget",
  { timeout: 10_000 },
  async (t) => {
    const api = await chatApi(t, yes, { prompt_tokens: 1, completion_tokens: 10_000_000 });
    const loaded = suiteOf(t, api.baseUrl, {}, 4);
    const rates = { cacheHit: 1000, cacheMiss: 1000, output: 1000 };
    const pricing = { ...loaded.pricing, usdPerMillionTokens: { [TARGET_MODEL]: { peak: rates, offPeak: rates } } };
    const store = storeFor(t, loaded);
    // Room for one reservation, so three workers wait.
    const options = { maxCostNusd: 900_000_000 };
    await assert.rejects(start({ ...loaded, pricing }, store, options), /Cannot count this cost exactly/);
    assert.equal(api.asked.length, 1);
    assert.equal(readRun(store.db, 1)?.stopReason, "crashed");
  },
);

test("--max-cost stops the run before the cap, and every request before it had its place", async (t) => {
  const api = await chatApi(t, yes);
  const loaded = suiteOf(t, api.baseUrl, {}, 20);
  // Off-peak, the bound of one request is about 317,000 nUSD, most of it for 500 tokens of output, and it costs 15,120.
  const cap = 500_000;
  const { attempts, run, stopReason } = await start(loaded, storeFor(t, loaded), { maxCostNusd: cap });
  assert.equal(stopReason, "budget");
  assert.ok(attempts.length > 2 && attempts.length < 20, `${attempts.length} attempts`);
  assert.equal(attempts.length, api.asked.length);
  assert.deepEqual(new Set(statuses(attempts)), new Set(["ok"]));
  const summary = summarizeRun(run);
  assert.ok((summary.totalSpentUsd ?? Number.NaN) * 1e9 <= cap);
  assert.equal(summary.missingAttempts, 20 - attempts.length);
  const none = await start(loaded, storeFor(t, loaded), { maxCostNusd: 1000 });
  assert.deepEqual([none.stopReason, none.attempts], ["budget", []]);
});

test("a judge that does not fit below --max-cost leaves its attempt ungraded and stops the run", async (t) => {
  const api = await chatApi(t, ({ model }) => (model === JUDGE_MODEL ? tie : "yes"));
  const graders = [
    { type: "contains" },
    {
      type: "llm-judge",
      mode: "pairwise",
      against: "reference",
      judge: { ...judgeOf(api.baseUrl), maxTokens: 100_000 },
    },
  ];
  const loaded = suiteOf(t, api.baseUrl, { graders });
  const { attempts, stopReason } = await start(loaded, storeFor(t, loaded), { maxCostNusd: 1_000_000 });
  assert.equal(stopReason, "budget");
  assert.equal(api.askedBy(JUDGE_MODEL).length, 0);
  for (const { status, passed, outputText, spentNusd, grades, judgeCalls, error } of attempts) {
    assert.deepEqual([status, passed, outputText, spentNusd, judgeCalls], ["ungraded", null, "yes", 15_120, []]);
    assert.equal(grades.length, 1);
    assert.match(
      error?.message ?? "",
      /^Judge deepseek-v4-pro: Stopped: the next request does not fit below --max-cost$/,
    );
  }
});

test("a retry has its own reservation, and an attempt that is stopped before it keeps what it has spent", async (t) => {
  const api = await chatApi(t, (_asked, count) => (count === 1 ? 503 : "yes"));
  const loaded = suiteOf(t, api.baseUrl, {}, 1);
  const enough = await start(loaded, storeFor(t, loaded));
  const [retried] = enough.attempts;
  const bound = (retried?.spentNusd ?? 0) - 15_120;
  assert.ok(bound > 300_000, "the refused request counts with its whole reservation");
  assert.equal(retried?.costNusd, 30_240, "the cost is that of the answer");

  const other = await chatApi(t, () => 503);
  const small = suiteOf(t, other.baseUrl, {}, 1);
  const { attempts, stopReason } = await start(small, storeFor(t, small), { maxCostNusd: bound + 15_000 });
  assert.deepEqual([stopReason, other.asked.length], ["budget", 1]);
  assert.deepEqual([attempts[0]?.status, attempts[0]?.spentNusd, attempts[0]?.passed], ["ungraded", bound, null]);
});

test("an error of the target is an attempt that did not pass, and the run is completed", async (t) => {
  const api = await chatApi(t, (_asked, count) => (count === 1 ? 400 : "yes"));
  const loaded = suiteOf(t, api.baseUrl);
  const { attempts, stopReason } = await start(loaded, storeFor(t, loaded), { concurrency: 1 });
  assert.equal(stopReason, null);
  assert.deepEqual([statuses(attempts), attempts[0]?.passed], [["error", "ok"], false]);
  assert.deepEqual(attempts[0]?.error, { code: "http_status", message: "HTTP 400: refused for [REDACTED]" });
  assert.deepEqual([attempts[0]?.costNusd, attempts[0]?.spentNusd, attempts[0]?.grades], [0, 0, []]);
});

test("--require-off-peak sends nothing at peak, but still takes answers from the cache", async (t) => {
  const api = await chatApi(t, yes);
  const loaded = suiteOf(t, api.baseUrl);
  const store = storeFor(t, loaded);
  const atPeak = await start(loaded, store, { requireOffPeak: true, now: () => PEAK });
  assert.deepEqual([atPeak.stopReason, atPeak.attempts, api.asked.length], ["peak", [], 0]);
  await start(loaded, store, { requireOffPeak: true, now: () => new Date(PEAK.getTime() - 2 * 3_600_000) });
  const cached = await start(loaded, store, { requireOffPeak: true, now: () => PEAK });
  assert.deepEqual([cached.stopReason, cached.attempts.length, api.asked.length], [null, 2, 2]);
  // Without the flag, the peak only costs more.
  const free = await start(loaded, store, { now: () => PEAK, readCache: false });
  assert.deepEqual([free.stopReason, free.attempts[0]?.spentNusd, free.attempts[0]?.isPeak], [null, 30_240, true]);
});

test("--require-off-peak stops a run that crosses 01:00 UTC, also before a retry and before a judge", async (t) => {
  const before = new Date("2026-12-28T00:59:59.999Z");
  const after = new Date("2026-12-28T01:00:00Z");
  const crossing = async (
    reply: Parameters<typeof chatApi>[1],
    last: number,
    graders: object[] = [{ type: "contains" }],
  ) => {
    let now = before;
    // The peak begins while the server answers the request number `last`.
    const api = await chatApi(t, (asked, count) => {
      if (count === last) now = after;
      return reply(asked, count);
    });
    const judged = graders.map((grader) => ("judge" in grader ? { ...grader, judge: judgeOf(api.baseUrl) } : grader));
    const loaded = suiteOf(t, api.baseUrl, { graders: judged }, 5);
    const options = { requireOffPeak: true, now: () => now, concurrency: 1 };
    const result = await start(loaded, storeFor(t, loaded), options);
    assert.deepEqual([result.stopReason, api.asked.length], ["peak", last]);
    return result.attempts;
  };
  assert.deepEqual(statuses(await crossing(yes, 3)), ["ok", "ok", "ok"]);

  const [retried] = await crossing(() => 503, 1);
  assert.deepEqual([retried?.status, retried?.error?.code], ["ungraded", "aborted"]);
  assert.ok((retried?.spentNusd ?? 0) > 0);

  const pairwise = { type: "llm-judge", mode: "pairwise", against: "reference", judge: true };
  const [judged, ...none] = await crossing(({ model }) => (model === JUDGE_MODEL ? tie : "yes"), 2, [pairwise]);
  assert.deepEqual([judged?.status, judged?.outputText, none], ["ungraded", "yes", []]);
  assert.deepEqual(
    judged?.judgeCalls.map(({ callOrder, verdict }) => [callOrder, verdict]),
    [["AB", "tie"]],
  );
});

test("Ctrl+C stops the running attempts and starts no new ones", async (t) => {
  const controller = new AbortController();
  const api = await chatApi(t, (_asked, count) => {
    if (count < 3) return "yes";
    setTimeout(() => controller.abort(), 20);
    return null;
  });
  const loaded = suiteOf(t, api.baseUrl, {}, 6);
  const { attempts, stopReason } = await start(loaded, storeFor(t, loaded), {
    concurrency: 1,
    signal: controller.signal,
  });
  assert.deepEqual([stopReason, api.asked.length], ["interrupted", 3]);
  assert.deepEqual(statuses(attempts), ["ok", "ok", "ungraded"]);
  assert.ok((attempts[2]?.spentNusd ?? 0) > 300_000, "nobody knows whether it was billed");

  const quick = await chatApi(t, yes);
  const cached = suiteOf(t, quick.baseUrl);
  const store = storeFor(t, cached);
  await start(cached, store);
  const never = await start(cached, store, { signal: controller.signal });
  assert.deepEqual([never.stopReason, never.attempts], ["interrupted", []], "also with every answer in the cache");
});

test("the reason of a stopped run is the first one", async (t) => {
  const controller = new AbortController();
  let now = OFF_PEAK;
  // The first request hangs. After the second one the peak begins, so its retry is not sent, and only then comes Ctrl+C.
  const api = await chatApi(t, (_asked, count) => {
    if (count === 1) return null;
    now = NEXT_PEAK;
    setTimeout(() => controller.abort(), 100);
    return 503;
  });
  const loaded = suiteOf(t, api.baseUrl);
  const options = { requireOffPeak: true, now: () => now, signal: controller.signal };
  const { attempts, stopReason } = await start(loaded, storeFor(t, loaded), options);
  assert.deepEqual([stopReason, statuses(attempts)], ["peak", ["ungraded", "ungraded"]]);
  assert.deepEqual(
    new Set(attempts.map(({ error }) => error?.message)),
    new Set(["Stopped: it is peak time, and --require-off-peak is set", "The request was stopped"]),
  );
});

test("Ctrl+C while a request waits for the budget: it is not sent, and the reason is not the budget", async (t) => {
  const controller = new AbortController();
  const api = await chatApi(t, () => {
    setTimeout(() => controller.abort(), 50);
    return null;
  });
  const loaded = suiteOf(t, api.baseUrl, {}, 4);
  // Room for one reservation, so three workers wait.
  const options = { signal: controller.signal, maxCostNusd: 400_000 };
  const { attempts, stopReason } = await start(loaded, storeFor(t, loaded), options);
  assert.deepEqual([stopReason, api.asked.length, statuses(attempts)], ["interrupted", 1, ["ungraded"]]);
});

test("a reservation that is granted after Ctrl+C or after the peak began is given back, and nothing is sent", async (t) => {
  const api = await chatApi(t, yes);
  const loaded = suiteOf(t, api.baseUrl);
  const [target] = loaded.suite.targets;
  assert.ok(target?.type === "openai-compat");
  const ways = [
    { requireOffPeak: false, message: "Stopped: the run was interrupted" },
    { requireOffPeak: true, message: "Stopped: it is peak time, and --require-off-peak is set" },
  ];
  await Promise.all(
    ways.map(async ({ requireOffPeak, message }) => {
      const controller = new AbortController();
      let now = OFF_PEAK;
      const budget = createBudget(null);
      const context: AskContext = {
        store: storeFor(t, loaded),
        pricing: loadPricing(),
        budget: {
          ...budget,
          reserve: async (bound) => {
            const reservation = await budget.reserve(bound);
            // It comes while the request waits for its place.
            if (requireOffPeak) now = PEAK;
            else controller.abort();
            return reservation;
          },
        },
        env,
        requireOffPeak,
        readCache: true,
        signal: controller.signal,
        now: () => now,
        warn: assert.fail,
        running: new Map(),
      };
      const bill = { sent: false, costNusd: null, spentNusd: null, isPeak: null };
      await assert.rejects(askChat(target, [{ role: "user", content: "Hi" }], bill, context), { message });
      assert.deepEqual([budget.spentNusd(), budget.reservedNusd(), bill.sent], [0, 0, false]);
    }),
  );
  assert.equal(api.asked.length, 0);
});

test("an API that reports more tokens than its request can have gives one warning", async (t) => {
  const api = await chatApi(t, yes, { prompt_tokens: 9_000_000, completion_tokens: 1 });
  const loaded = suiteOf(t, api.baseUrl);
  const { warnings } = await start(loaded, storeFor(t, loaded));
  assert.deepEqual(warnings, [
    "The API of deepseek-flash reports more tokens than a request can have, so --max-cost can be exceeded",
  ]);
});

/** A program that prints one hit and counts how often it was started. */
const PROGRAM = `
  import { appendFileSync } from "node:fs";
  appendFileSync("started", ".");
  console.log(JSON.stringify({ hits: [{ path: "src/" + process.argv[2] + ".ts" }] }));
`;

function cliSuite(t: TestContext, files: object, dir = folderWith(t, { "main.mjs": PROGRAM })): LoadedSuite {
  const target = {
    id: "tool",
    type: "cli",
    program: "node",
    args: ["main.mjs", "{{name}}"],
    files,
    targetRevision: "1",
  };
  const suite = {
    name: "tool",
    targets: [target],
    graders: [{ type: "must-include-files" }, { type: "recall", k: 5 }],
    cases: [
      { id: "a", input: { name: "a" }, expected: { mustIncludeFiles: ["src/a.ts"], relevantFiles: ["src/a.ts"] } },
    ],
  };
  writeFileSync(join(dir, "suite.yaml"), JSON.stringify(suite));
  return loadSuite(join(dir, "suite.yaml"));
}

test("an answer whose files cannot be read is an error and is not cached; a right one is", async (t) => {
  const wrong = cliSuite(t, { list: "results", path: "path" });
  const store = storeFor(t, wrong);
  const started = () => readFileSync(join(wrong.dir, "started"), "utf8").length;
  const first = await start(wrong, store);
  const [failed] = first.attempts;
  assert.deepEqual([failed?.status, failed?.error?.code, failed?.passed], ["error", "invalid_json", false]);
  assert.match(failed?.outputText ?? "", /src\/a\.ts/, "the answer can be looked at");
  assert.deepEqual([rows(store, "response_cache"), started(), first.stopReason], [0, 1, null]);

  const right = cliSuite(t, { list: "hits", path: "path" }, wrong.dir);
  const second = await start(right, store);
  assert.deepEqual([rows(store, "response_cache"), started()], [1, 2]);
  assert.deepEqual([second.attempts[0]?.passed, second.attempts[0]?.grades[1]?.score], [true, 1]);
  assert.deepEqual([second.attempts[0]?.costNusd, second.attempts[0]?.isPeak], [null, null]);

  // The files are read from the cached answer again, so the wrong mapping fails there too, without a start.
  const third = await start(wrong, store);
  assert.deepEqual([third.attempts[0]?.status, third.attempts[0]?.responseCacheHit, started()], ["error", true, 2]);
});

function mcpSuite(t: TestContext, fields: object = {}): LoadedSuite {
  const args = [join(import.meta.dirname, "mcp-mock.ts")];
  const target = {
    id: "server",
    type: "mcp",
    transport: "stdio",
    program: "node",
    args,
    tool: "search",
    arguments: { query: "{{query}}" },
    files: { list: "hits", path: "path" },
    targetRevision: "1",
    ...fields,
  };
  const expected = { mustIncludeFiles: ["src/a.ts"] };
  const suite = {
    name: "server",
    targets: [target],
    graders: [{ type: "must-include-files" }],
    cases: ["a", "b", "c"].map((id) => ({ id, input: { query: "src/a.ts" }, expected })),
  };
  return loadSuite(join(folderWith(t, { "suite.yaml": suite }), "suite.yaml"));
}

test("an MCP server answers all attempts, and is not needed if every answer is in the cache", async (t) => {
  const loaded = mcpSuite(t);
  const store = storeFor(t, loaded);
  const first = await start(loaded, store);
  assert.deepEqual([first.stopReason, first.warnings, statuses(first.attempts)], [null, [], ["ok", "ok", "ok"]]);
  // At the peak of the next day, a start of the server would end the run.
  const second = await start(loaded, store, { requireOffPeak: true, now: () => NEXT_PEAK });
  assert.deepEqual([second.stopReason, second.attempts.length], [null, 3]);
  assert.ok(second.attempts.every((one) => one.responseCacheHit && one.passed));
});

test("a server that cannot be stopped is a warning and no failed attempt", async (t) => {
  const loaded = mcpSuite(t);
  const store = storeFor(t, loaded);
  const options = { env: { ...env } };
  hideKillTools(t);
  const { stopReason, warnings, attempts } = await start(loaded, store, options);
  assert.deepEqual([stopReason, attempts.map(({ passed }) => passed)], [null, [true, true, true]]);
  assert.equal(warnings.length, 1);
  assert.match(
    warnings[0] ?? "",
    /^The MCP server server: The MCP server was stopped, but its child processes may still/,
  );
});

test("a server that ends at once fails every attempt with its reason, and is started only once", async (t) => {
  const program = `import { appendFileSync } from "node:fs"; appendFileSync("started", "."); console.error("no index"); process.exit(3);`;
  const loaded = mcpSuite(t, { args: ["server.mjs"] });
  writeFileSync(join(loaded.dir, "server.mjs"), program);
  const { stopReason, warnings, attempts } = await start(loaded, storeFor(t, loaded));
  assert.deepEqual([stopReason, warnings], [null, []]);
  assert.deepEqual(statuses(attempts), ["error", "error", "error"]);
  assert.match(attempts[2]?.error?.message ?? "", /no index/);
  assert.equal(readFileSync(join(loaded.dir, "started"), "utf8"), ".");
});

test("something unexpected ends the run as crashed, stops the other workers and is thrown", async (t) => {
  const api = await chatApi(t, (_asked, count) => (count === 1 ? "yes" : null));
  const loaded = suiteOf(t, api.baseUrl, {}, 6);
  const store = storeFor(t, loaded);
  store.db.exec("CREATE TRIGGER full BEFORE INSERT ON attempts BEGIN SELECT RAISE(ABORT, 'the disk is full'); END");
  const startedAt = performance.now();
  await assert.rejects(start(loaded, store), /the disk is full/);
  assert.ok(performance.now() - startedAt < 5000, "the other requests hang until their timeout of 10 s");
  const run = readRun(store.db, 1);
  assert.deepEqual([run?.status, run?.stopReason], ["incomplete", "crashed"]);
  assert.ok(api.asked.length <= 4);
});

test("a program that is not there is refused before the run, and nothing is started", async (t) => {
  const loaded = cliSuite(t, { list: "hits", path: "path" });
  const store = storeFor(t, loaded);
  const outside = { root: join(loaded.dir, "main.mjs") };
  await assert.rejects(start(loaded, store, outside), { name: "ConfigError" });
  assert.equal(rows(store, "runs"), 0);
  assert.ok(!existsSync(join(loaded.dir, "started")));
});

test("the key is in no table after a run, although every answer and error had it", async (t) => {
  const api = await chatApi(t, ({ model }, count) =>
    model === JUDGE_MODEL ? `{"better":"tie","${KEY}":1}` : count % 2 === 0 ? 400 : KEY,
  );
  const graders = [
    { type: "contains" },
    { type: "llm-judge", mode: "pairwise", against: "reference", judge: judgeOf(api.baseUrl) },
  ];
  const loaded = suiteOf(t, api.baseUrl, { graders }, 4);
  const store = storeFor(t, loaded);
  await start(loaded, store, { label: KEY });
  const tables = ["runs", "cases", "attempts", "grades", "judge_calls", "response_cache"];
  const all = JSON.stringify(tables.map((table) => store.db.prepare(`SELECT * FROM ${table}`).all()));
  assert.ok(all.includes("[REDACTED]"));
  assert.ok(!all.includes(KEY));
});
