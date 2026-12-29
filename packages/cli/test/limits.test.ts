import assert from "node:assert/strict";
import { test } from "node:test";

import { summarizeRun } from "@llm-eval/core";

import { CASES, chatApi, COST_NUSD, llmEval, PEAK, start, storedRun, suiteFolder } from "./mock.ts";

test("--max-cost stops with 3 before it is exceeded", async (t) => {
  const api = await chatApi(t, () => "yes");
  const folder = suiteFolder(t, api.baseUrl);
  const cap = 0.001;
  const ended = await llmEval(folder, ["run", "v1.yaml", "--max-cost", String(cap)], { now: PEAK });
  assert.equal(ended.code, 3);
  assert.match(ended.stderr, /Run 1 is incomplete: the next request could have exceeded --max-cost\n$/);
  assert.match(ended.stdout, /status +incomplete \(budget\)\n/);
  assert.match(ended.stdout, /\* Run 1 is incomplete: its numbers are/);
  const run = storedRun(folder, 1);
  assert.deepEqual([run.status, run.stopReason], ["incomplete", "budget"]);
  // By what the API has seen, and not only by what we have counted.
  assert.ok(api.asked.length > 0 && api.asked.length < CASES * 3, `${api.asked.length} requests`);
  const paid = (api.asked.length * COST_NUSD) / 1e9;
  assert.ok(paid <= cap, `${paid} USD`);
  assert.equal(summarizeRun(run).totalSpentUsd, paid);
});

test("--require-off-peak sends nothing at peak and gives 3, and without it or off-peak the run goes on", async (t) => {
  const api = await chatApi(t, () => "yes");
  const folder = suiteFolder(t, api.baseUrl, { k: 1 });
  const refused = await llmEval(folder, ["run", "v1.yaml", "--require-off-peak"], { now: PEAK });
  assert.deepEqual([refused.code, api.asked.length], [3, 0]);
  assert.match(refused.stderr, /incomplete: it is peak time, and --require-off-peak is set/);
  assert.match(refused.stdout, /pass rate +n\/a\n/);
  assert.match(refused.stdout, /case-00 +no verdict +0 of 0 +never run\n/);

  assert.equal((await llmEval(folder, ["run", "v1.yaml", "--require-off-peak"])).code, 0);
  assert.equal(api.asked.length, CASES);
  assert.equal((await llmEval(folder, ["run", "v1.yaml", "--no-cache"], { now: PEAK })).code, 0);
  assert.equal(api.asked.length, CASES * 2);
});

test("a second run takes the answers from the cache, and with --no-cache it asks again", async (t) => {
  const api = await chatApi(t, () => "yes");
  const folder = suiteFolder(t, api.baseUrl, { k: 1 });
  await llmEval(folder, ["run", "v1.yaml"]);
  const cached = await llmEval(folder, ["run", "v1.yaml"]);
  assert.match(cached.stdout, /responseCacheHitRate +100\.0 %\n/);
  assert.equal(api.asked.length, CASES);
  assert.equal((await llmEval(folder, ["run", "v1.yaml", "--no-cache"])).code, 0);
  assert.equal(api.asked.length, CASES * 2);
});

test("an incomplete run gives 3 in a comparison, and is no baseline for latest", async (t) => {
  const api = await chatApi(t, () => "yes");
  const folder = suiteFolder(t, api.baseUrl, { k: 1 });
  await llmEval(folder, ["run", "v1.yaml", "--require-off-peak"], { now: PEAK });
  const none = await llmEval(folder, ["run", "v1.yaml", "--baseline", "latest"]);
  assert.deepEqual([none.code, none.stdout, api.asked.length], [2, "", 0]);
  assert.match(none.stderr, /no completed run of mock suite with the target flash/);
  const run = await llmEval(folder, ["run", "v1.yaml", "--baseline", "1", "--fail-on-regression"]);
  assert.equal(run.code, 3);
  assert.match(run.stderr, /Warning: the baseline run 1 is incomplete/);
  assert.equal((await llmEval(folder, ["compare", "1", "2"])).code, 3);
});

test("SIGINT stops the run, keeps what was made and gives 130", async (t) => {
  const { promise: waiting, resolve: hanging } = Promise.withResolvers<void>();
  const api = await chatApi(t, ({ index }) => {
    if (index < 4) return "yes";
    hanging();
    return null;
  });
  const folder = suiteFolder(t, api.baseUrl, { k: 1 });
  const { child, ended } = start(folder, ["run", "v1.yaml", "--concurrency", "1"]);
  await waiting;
  if (process.platform === "win32") child.send("SIGINT");
  else child.kill("SIGINT");
  const { code, stdout, stderr } = await ended;
  assert.equal(code, 130, stderr);
  assert.match(stderr, /Stopping\. Press Ctrl\+C again/);
  assert.match(stderr, /Run 1 is incomplete: it was interrupted\n$/);
  assert.match(stdout, /status +incomplete \(interrupted\)\n/);
  const run = storedRun(folder, 1);
  assert.deepEqual([run.status, run.stopReason], ["incomplete", "interrupted"]);
  assert.equal(run.cases.filter(({ attempts }) => attempts[0]?.status === "ok").length, 4);
  assert.equal(api.asked.length, 5);
});
