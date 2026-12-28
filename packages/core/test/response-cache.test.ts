import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import {
  createRedactor,
  hashOf,
  readCachedResponse,
  responseCacheKey,
  targetSchema,
  writeCachedResponse,
} from "../src/index.ts";
import type { CacheableCall, Target } from "../src/index.ts";
import { apiTarget, cliTarget, openForTest } from "./helpers.ts";

const call: CacheableCall = {
  dir: resolve("suites"),
  input: { question: "a", depth: 2 },
  sent: [{ role: "user", content: "a" }],
  attemptIndex: 0,
};
const parse = (target: object): Target => targetSchema.parse(target);
const key = (target: object, changes: Partial<CacheableCall> = {}) =>
  responseCacheKey(parse(target), { ...call, ...changes });

function openStore(t: TestContext, redact = createRedactor({}, [])) {
  return { db: openForTest(t), redact };
}

test("the key does not depend on the order of keys", () => {
  const reversed = Object.fromEntries(Object.entries(apiTarget).toReversed());
  assert.equal(key(reversed), key(apiTarget));
  assert.equal(
    key(apiTarget, { input: { depth: 2, question: "a" }, sent: [{ content: "a", role: "user" }] }),
    key(apiTarget),
  );
});

test("the key differs by attemptIndex, thinking and everything else that is sent", () => {
  const variants = [
    key(apiTarget),
    key(apiTarget, { attemptIndex: 1 }),
    key(apiTarget, { input: { question: "b" } }),
    key(apiTarget, { sent: [{ role: "user", content: "b" }] }),
    ...[
      { thinking: "enabled" },
      { thinking: "disabled" },
      { reasoningEffort: "high" },
      { responseFormat: "json_object" },
      { maxTokens: 501 },
      { temperature: 0 },
      { topP: 0.5 },
      { seed: 1 },
      { model: "deepseek-v4-pro" },
      { baseUrl: "https://example.com" },
      { id: "other" },
    ].map((change) => key({ ...apiTarget, ...change })),
  ];
  assert.ok(variants.every((variant) => /^[0-9a-f]{64}$/.test(variant ?? "")));
  assert.equal(new Set(variants).size, variants.length);
});

test("what does not change an answer is not in the key", () => {
  assert.equal(key({ ...apiTarget, timeoutMs: 5 }), key(apiTarget));
  assert.equal(key({ ...apiTarget, messages: [{ role: "user", content: "{{q}}" }] }), key(apiTarget));
  const cli = { ...cliTarget, targetRevision: "1" };
  assert.equal(key({ ...cli, files: { list: "other", path: "name" } }), key(cli));
});

test("programs and servers are cached only with a targetRevision, which is a part of the key", () => {
  const mcp = { id: "m", type: "mcp", transport: "stdio", program: "node", args: ["server.ts"], tool: "search" };
  for (const target of [cliTarget, mcp]) {
    assert.equal(key(target), null);
    const one = { ...target, targetRevision: "1" };
    const variants = [
      key(one),
      key({ ...target, targetRevision: "2" }),
      key({ ...one, cwd: "other" }),
      key({ ...one, program: "deno" }),
      key({ ...one, passEnv: ["LANG"] }),
      key({ ...one, id: "other" }),
      key(one, { dir: resolve("elsewhere") }),
      key(one, { sent: ["x"] }),
      key(one, { attemptIndex: 1 }),
    ];
    assert.ok(!variants.includes(null));
    assert.equal(new Set(variants).size, variants.length);
  }
  const server = { ...mcp, targetRevision: "1" };
  assert.notEqual(key({ ...server, args: ["other.ts"] }), key(server));
  assert.notEqual(key({ ...server, tool: "other" }), key(server));
  const http = {
    id: "m",
    type: "mcp",
    transport: "http",
    url: "https://a.test/mcp",
    tool: "search",
    targetRevision: "1",
  };
  assert.notEqual(key({ ...http, url: "https://b.test/mcp" }), key(http));
  assert.notEqual(key(http), key(server));
  assert.equal(key({ ...http, apiKeyEnv: "OTHER_KEY" }), key(http));
});

test("cwd is in the key as an absolute path with /", () => {
  const cwd = `${call.dir.replaceAll("\\", "/")}/tools`;
  const parameters = { id: "tool", type: "cli", program: "node", cwd, passEnv: [], targetRevision: "1" };
  assert.equal(
    key({ ...cliTarget, targetRevision: "1", cwd: "tools" }),
    hashOf({ format: 1, parameters, sent: hashOf(call.sent), input: hashOf(call.input), attemptIndex: 0 }),
  );
});

test("the key of a request stays the same from version to version", () => {
  // If this fails, answers that are already cached will not be found any more. If that is right, raise FORMAT.
  assert.equal(key(apiTarget), "6b7448e4769aeaa64993c86f093ab1fd6b44b8de7d25543edcea9c8e29ab2abd");
});

const response = {
  output: {
    text: "a",
    json: { hits: [{ path: "src/a.ts" }] },
    latencyMs: 12.5,
    usage: { promptTokens: 3, promptCacheHitTokens: 0, completionTokens: 1 },
  },
  costNusd: 7,
};
const now = new Date("2026-12-28T00:00:00Z");
const later = (days: number, ms = 0) => new Date(now.getTime() + days * 86_400_000 + ms);

test("an entry is read for 7 days, and a new answer replaces it", (t) => {
  const store = openStore(t);
  assert.equal(readCachedResponse(store.db, "k", now), null);
  writeCachedResponse(store, "k", response, now);
  assert.deepEqual(readCachedResponse(store.db, "k", later(7)), response);
  assert.equal(readCachedResponse(store.db, "k", later(7, 1)), null);
  const second = { output: { text: "b", latencyMs: 1 }, costNusd: null };
  writeCachedResponse(store, "k", second, later(8));
  assert.deepEqual(readCachedResponse(store.db, "k", later(9)), second);
});

test("an entry from the future and one without the shape of an answer count as missing", (t) => {
  const store = openStore(t);
  writeCachedResponse(store, "k", response, later(1));
  assert.equal(readCachedResponse(store.db, "k", now), null);
  writeCachedResponse(store, "k", { ...response, output: { text: "a", latencyMs: Number.NaN } }, now);
  assert.equal(readCachedResponse(store.db, "k", now), null);
  for (const damage of ["output_json = '{'", "created_at = 'yesterday'"]) {
    writeCachedResponse(store, "k", response, now);
    store.db.exec(`UPDATE response_cache SET ${damage}`);
    assert.equal(readCachedResponse(store.db, "k", now), null, damage);
  }
});

test("a cached answer is redacted once more, in its text and in its JSON", (t) => {
  const store = openStore(t, createRedactor({ MY_PROVIDER: 'quote"d-secret' }, ["MY_PROVIDER"]));
  const output = { text: 'x quote"d-secret', json: { 'quote"d-secret': ['quote"d-secret'] }, latencyMs: 1 };
  writeCachedResponse(store, "k", { output, costNusd: null }, now);
  assert.deepEqual(readCachedResponse(store.db, "k", now)?.output, {
    text: "x [REDACTED]",
    json: { "[REDACTED]": ["[REDACTED]"] },
    latencyMs: 1,
  });
});
