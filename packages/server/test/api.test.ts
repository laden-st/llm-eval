import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { compareSides, finishRun, graderSchema, overviewOf, readAttempts, readRun, saveAttempt } from "@llm-eval/core";
import type { ComparedSides, DetailedAttempt, NewAttempt, RunOverview } from "@llm-eval/core";
import { hc } from "hono/client";

import type { AppType, ListedRun } from "../src/index.ts";
import { addRun, apiTarget, ask, AT, forAll, judge, newStore, serve } from "./helpers.ts";

const json = async <T>(url: string, path: string): Promise<T> => {
  const answer = await ask(url, path);
  assert.equal(answer.status, 200, `${path}: ${answer.body}`);
  assert.equal(answer.headers["content-type"], "application/json");
  return JSON.parse(answer.body) as T;
};

test("the list has every run with its numbers, the newest first and without the cases", async (t) => {
  const store = newStore(t);
  addRun(store, { a: "++", b: "+-" });
  addRun(store, { a: "--", b: "++" }, { label: "second" });
  const { url } = await serve(t, store);
  const runs = await json<ListedRun[]>(url, "/api/runs");
  assert.deepEqual(
    runs.map(({ run, cases, summary }) => [run.id, run.label, run.status, cases, summary.passRate, summary.k]),
    [
      [2, "second", "completed", 2, 0.5, 2],
      [1, null, "completed", 2, 0.75, 2],
    ],
  );
  assert.deepEqual(
    runs.map(({ run }) => run.finishedAt),
    ["2026-12-28T12:01:00.000Z", "2026-12-28T12:01:00.000Z"],
  );
  assert.deepEqual(runs[1]?.summary.verdicts, { pass: 1, fail: 0, flaky: 1 });
  assert.equal(runs[1]?.summary.latencyMs.p95, 5);
  assert.ok(runs.every(({ run, summary }) => !("cases" in run) && !("cases" in summary)));
});

test("a running run is read again each time, also when it finishes, and a new one appears", async (t) => {
  const store = newStore(t);
  const { url } = await serve(t, store);
  assert.deepEqual(await json(url, "/api/runs"), []);
  // Another connection, because that of the server only reads.
  using writer = new DatabaseSync(store.file);
  const other = { db: writer, redact: String };
  const id = addRun(other, { a: "+", b: "" }, { finished: false });
  const states = async () =>
    (await json<ListedRun[]>(url, "/api/runs")).map(({ run, cases, summary }) => [
      run.status,
      cases,
      summary.missingAttempts,
      summary.passRate,
    ]);
  assert.deepEqual(await states(), [["running", 2, 1, 1]]);
  const attempt: NewAttempt = {
    ...(readAttempts(writer, id, "a")[0] as unknown as NewAttempt),
    runId: id,
    caseId: "b",
    passed: false,
    output: { text: "no", latencyMs: 1 },
    startedAt: AT,
  };
  saveAttempt(other, attempt);
  assert.deepEqual(await states(), [["running", 2, 0, 0.5]]);
  finishRun(other, id, null, AT);
  assert.deepEqual(await states(), [["completed", 2, 0, 0.5]]);
  assert.deepEqual(await states(), [["completed", 2, 0, 0.5]]);
});

test("the list reads the attempts of a finished run only once", async (t) => {
  const store = newStore(t);
  addRun(store, { a: "+" });
  const { url } = await serve(t, store);
  const { prepare } = DatabaseSync.prototype;
  let reads = 0;
  t.mock.method(DatabaseSync.prototype, "prepare", function counted(this: DatabaseSync, sql: string) {
    if (sql.includes(" FROM attempts WHERE ")) reads += 1;
    return prepare.call(this, sql);
  });
  const first = await json(url, "/api/runs");
  assert.equal(reads, 1);
  assert.deepEqual(await json(url, "/api/runs"), first);
  assert.equal(reads, 1);
});

test("a run that got the id of a deleted one is not taken for it, and a new label is shown", async (t) => {
  const store = newStore(t);
  addRun(store, { a: "+" }, { label: "first" });
  const { url } = await serve(t, store);
  const shown = async () =>
    (await json<ListedRun[]>(url, "/api/runs")).map(({ run, summary }) => [run.id, run.label, summary.passRate]);
  assert.deepEqual(await shown(), [[1, "first", 1]]);
  using writer = new DatabaseSync(store.file);
  writer.exec("UPDATE runs SET label = 'renamed'");
  assert.deepEqual(await shown(), [[1, "renamed", 1]]);
  writer.exec("PRAGMA foreign_keys = ON; DELETE FROM runs");
  addRun({ db: writer, redact: String }, { a: "-" }, { label: "second", startedAt: new Date(AT.getTime() + 1000) });
  assert.deepEqual(await shown(), [[1, "second", 0]]);
});

test("one run has its summary with a line for each case, and no answers", async (t) => {
  const store = newStore(t);
  const id = addRun(store, { a: "++", b: "+-" });
  const { url } = await serve(t, store);
  const run = readRun(store.db, id);
  assert.ok(run);
  const answer = await json<RunOverview>(url, `/api/runs/${id}`);
  assert.deepEqual(answer, JSON.parse(JSON.stringify(overviewOf(run))));
  assert.deepEqual(
    answer.summary.cases.map(({ caseId, verdict, passed }) => [caseId, verdict, passed]),
    [
      ["a", "pass", 2],
      ["b", "flaky", 1],
    ],
  );
  assert.ok(!("cases" in answer.run));
});

const usage = { promptTokens: 7, promptCacheHitTokens: 5, completionTokens: 3, reasoningTokens: 2 };
const call: NewAttempt["judgeCalls"][number] = {
  graderIndex: 1,
  callOrder: "AB",
  status: "ok",
  error: null,
  request: { messages: ["AB"] },
  responseText: '{"better":"first"}',
  verdict: "first",
  responseCacheHit: false,
  usage,
  costNusd: 8,
  spentNusd: 4,
  isPeak: true,
  responseModel: "judge-1",
  systemFingerprint: "fp-judge",
};

test("a case has its attempts with request, answer, grades, cost, and the judge calls in both orders", async (t) => {
  const store = newStore(t);
  const failed = { status: "error", error: { code: "timeout", message: "after 1 ms" }, verdict: null } as const;
  const id = addRun(
    store,
    { a: "+++", b: "+" },
    {
      graders: [graderSchema.parse({ type: "contains" }), judge],
      attempt: {
        output: { text: "the answer", latencyMs: 12.5, usage, responseModel: "m-1", finishReason: "stop" },
        outputFiles: ["src/a.ts"],
        judgeCalls: [call, { ...call, ...failed, callOrder: "BA", request: { messages: ["BA"] }, responseText: null }],
      },
    },
  );
  const { url } = await serve(t, store);
  const answer = await json<{ run: { id: number }; caseId: string; attempts: DetailedAttempt[] }>(
    url,
    `/api/runs/${id}/cases/a`,
  );
  assert.deepEqual([answer.run.id, answer.caseId], [id, "a"]);
  assert.deepEqual(
    answer.attempts.map(({ attemptIndex, request }) => [attemptIndex, request]),
    [0, 1, 2].map((index) => [index, { messages: [{ role: "user", content: `attempt ${index}` }] }]),
  );
  const [first] = answer.attempts;
  assert.ok(first);
  const { judgeCalls, request: _request, ...rest } = first;
  assert.deepEqual(rest, {
    attemptIndex: 0,
    status: "ok",
    error: null,
    passed: true,
    outputText: "the answer",
    outputFiles: ["src/a.ts"],
    latencyMs: 12.5,
    usage,
    responseCacheHit: false,
    costNusd: 20,
    spentNusd: 10,
    isPeak: false,
    finishReason: "stop",
    responseModel: "m-1",
    systemFingerprint: null,
    startedAt: AT.toISOString(),
    grades: [{ graderIndex: 0, type: "contains", passed: true, score: null, details: {} }],
  });
  assert.deepEqual(judgeCalls, [
    call,
    { ...call, ...failed, callOrder: "BA", request: { messages: ["BA"] }, responseText: null },
  ]);
});

test("a case that never ran has no attempts, and is not taken for a missing one", async (t) => {
  const store = newStore(t);
  addRun(store, { a: "+", never: "" }, { finished: false });
  const { url } = await serve(t, store);
  const answer = await json<{ attempts: unknown[] }>(url, "/api/runs/1/cases/never");
  assert.deepEqual(answer.attempts, []);
});

const marks = (mark: string) => Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`c${index}`, mark]));

test("a comparison has both sides at the smaller k and the p-values", async (t) => {
  const store = newStore(t);
  addRun(store, marks("+"));
  addRun(store, { ...marks("++"), c0: "--", c1: "--" });
  const { url } = await serve(t, store);
  const [a, b] = [readRun(store.db, 1), readRun(store.db, 2)];
  assert.ok(a && b);
  const answer = await json<ComparedSides>(url, "/api/compare?a=1&b=2");
  assert.deepEqual(answer, JSON.parse(JSON.stringify(compareSides(a, b))));
  assert.deepEqual([answer.a.run.id, answer.b.run.id, answer.b.run.k, answer.b.summary.k], [1, 2, 2, 1]);
  assert.deepEqual([answer.comparison.gate.exitCode, answer.comparison.passRate?.signTest.p], [1, 0.5]);
  assert.ok(answer.comparison.passRate?.bootstrap);
});

test("what is no id is 400, and what is not there is 404", async (t) => {
  const store = newStore(t);
  addRun(store, { a: "+" });
  const { url } = await serve(t, store);
  const wrong = [
    "0",
    "-1",
    "1.5",
    "1e0",
    "01",
    "x",
    "%20",
    "1%20",
    "NaN",
    "9007199254740993",
    "9".repeat(400),
    "%31%00",
  ];
  const expected: [string, number][] = [
    ...wrong.flatMap((id): [string, number][] => [
      [`/api/runs/${id}`, 400],
      [`/api/runs/${id}/cases/a`, 400],
      [`/api/compare?a=${id}&b=1`, 400],
      [`/api/compare?a=1&b=${id}`, 400],
    ]),
    ["/api/compare", 400],
    ["/api/compare?a=1", 400],
    ["/api/compare?b=1", 400],
    ["/api/compare?a=&b=1", 400],
    ["/api/runs/2", 404],
    ["/api/runs/9007199254740991", 404],
    ["/api/runs/2/cases/a", 404],
    ["/api/runs/1/cases/b", 404],
    ["/api/runs/1/cases/A", 404],
    ["/api/runs/1/cases/", 404],
    ["/api/runs/1/cases", 404],
    ["/api/runs/1/cases/a/b", 404],
    ["/api/runs/1/cases/%zz", 404],
    ["/api/compare?a=1&b=2", 404],
    ["/api/compare?a=2&b=1", 404],
    ["/api/", 404],
    ["/api", 404],
    ["/api/run", 404],
  ];
  await forAll(expected, async ([path, status]) => {
    const answer = await ask(url, path);
    assert.equal(answer.status, status, `${path}: ${answer.body}`);
    assert.deepEqual(Object.keys(JSON.parse(answer.body) as object), ["error"], path);
    assert.equal(answer.headers["cache-control"], "no-store", path);
  });
});

test("a case is found whatever stands in its id, except for the two names that a URL cannot carry", async (t) => {
  const store = newStore(t);
  const ids = [
    "with a space",
    "src/auth/login.ts",
    "../../etc/passwd",
    "..\\..\\windows",
    "a%2Fb",
    "%2e%2e",
    "100%",
    "a+b",
    "what?a=1&b=2#top",
    "ключ → 鍵 🔑",
    "line\nbreak",
    "...",
    "'; DROP TABLE runs; --",
    "<script>alert(1)</script>",
  ];
  addRun(store, Object.fromEntries([...ids, "..", "."].map((id) => [id, "+"])));
  const { url } = await serve(t, store);
  await forAll(ids, async (id) => {
    const answer = await json<{ caseId: string; attempts: unknown[] }>(
      url,
      `/api/runs/1/cases/${encodeURIComponent(id)}`,
    );
    assert.deepEqual([answer.caseId, answer.attempts.length], [id, 1], id);
  });
  // Every browser takes these for a way through the folders. They get an error and never another case.
  await forAll(["..", "."], async (id) => {
    const answer = await fetch(`${url}api/runs/1/cases/${encodeURIComponent(id)}`);
    assert.equal(answer.status, 404, id);
    await answer.body?.cancel();
  });
  // The refusal of the adapter itself.
  assert.equal((await ask(url, "/api/runs/1/cases/%2e%2e")).status, 400);
  assert.equal((await ask(url, "/api/runs/1/cases/%2e%2e%2f%2e%2e%2fsecret")).status, 404);
});

test("the typed client of hono knows the routes and their answers", async (t) => {
  const store = newStore(t);
  addRun(store, { "a/b c": "+-" });
  const { url } = await serve(t, store);
  const { api } = hc<AppType>(url);
  const [listed] = await (await api.runs.$get()).json();
  const passRate: number | null | undefined = listed?.summary.passRate;
  assert.equal(passRate, 0.5);
  // The client puts a parameter into the path as it is.
  const param = { id: "1", caseId: encodeURIComponent("a/b c") };
  const one = await (await api.runs[":id"].cases[":caseId"].$get({ param })).json();
  const output: string | null | undefined = one.attempts[1]?.outputText;
  assert.equal(output, "no");
  const compared = await (await api.compare.$get({ query: { a: "1", b: "1" } })).json();
  const code: 0 | 1 | 3 = compared.comparison.gate.exitCode;
  assert.equal(code, 0);
});

test("a key that got its value after the run was stored is in no answer", async (t) => {
  const store = newStore(t);
  // Without a known form and without a secret-like name: only the stored run says that these variables hold keys.
  const secret = "correct horse battery";
  const judged = "staple of the judge";
  const word = "a secret of the environment";
  const id = `case ${secret}`;
  const run = {
    suiteName: `suite ${secret}`,
    label: `label ${secret}`,
    graders: [graderSchema.parse({ type: "contains" }), judge],
    attempt: {
      request: { headers: { [secret]: secret } },
      output: { text: `${secret}, ${judged}, ${word} and sk-test-secret-123456`, latencyMs: 1 },
      outputFiles: [`src/${secret}.ts`],
      grades: [{ graderIndex: 0, type: "contains", passed: true, score: null, details: { missing: secret } }],
      judgeCalls: [{ ...call, request: { prompt: judged }, responseText: judged }],
    },
  } satisfies Parameters<typeof addRun>[2];
  addRun(store, { [id]: "+" }, run);
  addRun(store, { [id]: "+" }, run);
  const shown = async (env: Record<string, string>) => {
    const { url } = await serve(t, { db: store.db, env });
    const caseId = encodeURIComponent(env["MY_PROVIDER"] ? "case [REDACTED]" : id);
    const paths = ["/api/runs", "/api/runs/1", `/api/runs/1/cases/${caseId}`, "/api/compare?a=1&b=2"];
    return Promise.all(
      paths.map(async (path) => {
        const answer = await ask(url, path);
        assert.equal(answer.status, 200, path);
        return answer.body;
      }),
    );
  };
  const before = await shown({});
  assert.ok(
    before.every((body) => body.includes(secret)),
    "it is in the database",
  );
  assert.ok(before[2]?.includes(judged) && before[2].includes(word));

  const after = await shown({ MY_PROVIDER: secret, JUDGE_PROVIDER: judged, SOME_TOKEN: word });
  for (const body of after) {
    for (const one of [secret, judged, word, "sk-test-secret-123456"]) assert.ok(!body.includes(one), one);
    assert.ok(body.includes("[REDACTED]"));
    JSON.parse(body);
  }
  assert.ok(after[3]?.includes('"caseId":"case [REDACTED]"'), "the comparison names its cases");
});

test("a run of the list is redacted with the names of all runs", async (t) => {
  const store = newStore(t);
  addRun(store, { a: "+" }, { label: "key of the other run" });
  addRun(store, { a: "+" }, { target: { ...apiTarget, apiKeyEnv: "OTHER" } as typeof apiTarget });
  const { url } = await serve(t, { db: store.db, env: { OTHER: "key of the other run" } });
  const runs = await json<ListedRun[]>(url, "/api/runs");
  assert.equal(runs[1]?.run.label, "[REDACTED]");
});
