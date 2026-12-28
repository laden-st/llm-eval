import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { callChat, chatRequest, createRedactor, TargetError, targetSchema } from "../src/index.ts";
import type { ChatContext, ChatModel, Usage } from "../src/index.ts";
import { apiTarget } from "./helpers.ts";
import { bodyOf, KEY, listen } from "./mcp-mock.ts";

const env = { DEEPSEEK_API_KEY: KEY };
const messages = [{ role: "user" as const, content: "Hi" }];
const usage = { prompt_tokens: 10, completion_tokens: 5 };
const NOTHING: Usage = { promptTokens: 0, promptCacheHitTokens: 0, completionTokens: 0 };
const COUNTED: Usage = { promptTokens: 10, promptCacheHitTokens: 0, completionTokens: 5 };

const answer = (content: string | null, more: object = {}, finish_reason = "stop") => ({
  model: "deepseek-flash-0914",
  system_fingerprint: "fp_1",
  choices: [{ index: 0, finish_reason, message: { role: "assistant", content } }],
  usage,
  ...more,
});

type Step = object | ((request: IncomingMessage, response: ServerResponse) => void);
const status =
  (code: number, headers: Record<string, string> = {}, body?: string): Step =>
  (request, response) =>
    response.writeHead(code, headers).end(body ?? `Bad key: ${request.headers.authorization}`);

const silent: Step = () => {};
const reset: Step = (request) => request.socket.destroy();
const half: Step = (request, response) => {
  response.writeHead(200, { "content-length": "100" }).write("{", () => request.socket.destroy());
};
const endless: Step = (_request, response) => {
  const more = () => {
    while (!response.destroyed && response.write(" ".repeat(1024 * 1024)));
  };
  response.on("drain", more);
  more();
};
const slowBody: Step = (_request, response) => void response.writeHead(200).write("{");

interface Seen {
  at: number;
  url: string | undefined;
  authorization: string | undefined;
  body: unknown;
}

/** An API that gives one step after the other, and then the last one again and again. */
async function mock(t: TestContext, steps: Step[], fields: object = {}) {
  const seen: Seen[] = [];
  const reply = async (request: IncomingMessage, response: ServerResponse) => {
    const step = steps[Math.min(seen.length, steps.length - 1)];
    const { url, headers } = request;
    const one: Seen = { at: performance.now(), url, authorization: headers.authorization, body: undefined };
    seen.push(one);
    one.body = JSON.parse(await bodyOf(request));
    if (typeof step === "function") step(request, response);
    else response.writeHead(200, { "content-type": "application/json" }).end(`\n\n${JSON.stringify(step)}`);
  };
  const baseUrl = await listen(t, (request, response) => void reply(request, response));
  const model = targetSchema.parse({ ...apiTarget, baseUrl, timeoutMs: 10_000, ...fields }) as ChatModel;
  const settled: (Usage | null)[] = [];
  const context: ChatContext = {
    env,
    redact: createRedactor(env, ["DEEPSEEK_API_KEY"]),
    // No random wait before a retry.
    random: () => 0,
    onRequest: async () => (known) => void settled.push(known),
  };
  return {
    seen,
    settled,
    ask: (more: Partial<ChatContext> = {}) => callChat(model, messages, { ...context, ...more }),
    /** The error of the call, which never has the key in it. */
    async error(more: Partial<ChatContext> = {}): Promise<string> {
      const error: unknown = await callChat(model, messages, { ...context, ...more }).then(
        () => assert.fail("no error"),
        (reason: unknown) => reason,
      );
      assert.ok(error instanceof TargetError, String(error));
      assert.doesNotMatch(`${error.message} ${error.stack}`, /sk-test/);
      return `${error.code}: ${error.message}`;
    },
  };
}

test("only the parameters that are set are sent", () => {
  const model = targetSchema.parse(apiTarget) as ChatModel;
  assert.deepEqual(chatRequest(model, messages), { model: "deepseek-flash", messages, max_tokens: 500 });
  const all: ChatModel = {
    ...model,
    temperature: 0,
    topP: 0.5,
    seed: 0,
    reasoningEffort: "high",
    thinking: "disabled",
    responseFormat: "json_object",
  };
  assert.deepEqual(chatRequest(all, messages), {
    model: "deepseek-flash",
    messages,
    max_tokens: 500,
    temperature: 0,
    top_p: 0.5,
    seed: 0,
    reasoning_effort: "high",
    thinking: { type: "disabled" },
    response_format: { type: "json_object" },
  });
  assert.ok(!("thinking" in chatRequest({ ...model, thinking: null }, messages)), "null of a judge leaves it out");
});

test("an answer with the tokens of DeepSeek, and with those of OpenAI", async (t) => {
  const details = { completion_tokens_details: { reasoning_tokens: 3 } };
  const deepseek = { ...usage, ...details, prompt_cache_hit_tokens: 8, prompt_tokens_details: { cached_tokens: 1 } };
  const api = await mock(t, [answer("Hello", { usage: deepseek })]);
  const { latencyMs, ...output } = await api.ask();
  assert.ok(latencyMs > 0);
  const counted = { ...COUNTED, promptCacheHitTokens: 8, reasoningTokens: 3 };
  assert.deepEqual(output, {
    text: "Hello",
    usage: counted,
    responseModel: "deepseek-flash-0914",
    systemFingerprint: "fp_1",
    finishReason: "stop",
  });
  assert.deepEqual(api.settled, [counted]);
  assert.equal(api.seen[0]?.url, "/chat/completions");
  assert.equal(api.seen[0]?.authorization, `Bearer ${KEY}`);
  assert.deepEqual(api.seen[0]?.body, { model: "deepseek-flash", messages, max_tokens: 500 });

  const openai = await mock(t, [answer("Hi", { usage: { ...usage, prompt_tokens_details: { cached_tokens: 4 } } })]);
  assert.deepEqual((await openai.ask()).usage, { ...COUNTED, promptCacheHitTokens: 4 });
});

test("tokens that are missing or make no sense are unknown, not 0", async (t) => {
  const numbers = [
    { ...usage, prompt_tokens: -1 },
    { ...usage, prompt_tokens: 1e15 },
    { ...usage, completion_tokens: 1.5 },
  ];
  const wrong = [undefined, null, {}, ...numbers];
  const check = async (one: unknown) => {
    const api = await mock(t, [answer("Hi", { usage: one })]);
    assert.ok(!("usage" in (await api.ask())));
    assert.deepEqual(api.settled, [null]);
  };
  await Promise.all(wrong.map(check));
});

test("429 with Retry-After waits as long as asked, then the answer counts", async (t) => {
  const api = await mock(t, [status(429, { "retry-after": "1" }), answer("Hi")]);
  const output = await api.ask();
  const [first, second] = api.seen;
  assert.ok(first && second && second.at - first.at >= 990, "waited a second");
  assert.ok(output.latencyMs < 900, "the wait is not a part of the latency");
  assert.deepEqual(api.settled, [NOTHING, COUNTED], "every request is settled once; a refused one costs nothing");
});

test("Retry-After can be a date, and one that is too far away ends the attempt", async (t) => {
  const date = { "retry-after": "Mon, 28 Dec 2026 02:00:01 GMT" };
  const soon = await mock(t, [status(503, date), answer("Hi")]);
  await soon.ask({ now: () => new Date("2026-12-28T02:00:00.500Z") });
  const [first, second] = soon.seen;
  assert.ok(first && second && second.at - first.at >= 490);
  const late = await mock(t, [status(429, { "retry-after": "3600" }, "busy")]);
  assert.equal(await late.error(), "http_status: HTTP 429, asks to wait 3600 s: busy");
  assert.equal(late.seen.length, 1);
});

test("without Retry-After, the wait before a retry is random and grows", async (t) => {
  const api = await mock(t, [status(500)]);
  await api.error({ random: () => 0.3 });
  const [first = 0, second = 0, third = 0] = api.seen.map(({ at }) => at);
  assert.ok(second - first >= 290 && second - first < 590, `${second - first} ms`);
  assert.ok(third - second >= 590, `${third - second} ms`);
});

test("500 then 200 is an answer; what a failed request cost is unknown", async (t) => {
  const api = await mock(t, [status(500), answer("Hi")]);
  assert.equal((await api.ask()).text, "Hi");
  assert.deepEqual(api.settled, [null, COUNTED]);
});

test("after three tries it is an error, and the key that the server repeats is not in it", async (t) => {
  const api = await mock(t, [status(500)]);
  assert.equal(await api.error(), "http_status: HTTP 500: Bad key: Bearer [REDACTED] (after 3 tries)");
  assert.equal(api.seen.length, 3);
  const refused = await mock(t, [status(401)]);
  assert.equal(await refused.error(), "http_status: HTTP 401: Bad key: Bearer [REDACTED]");
  assert.equal(refused.seen.length, 1, "a wrong key is not tried again");
});

test("a lost connection is tried again, before and inside the answer", async (t) => {
  const api = await mock(t, [reset, half, answer("Hi")]);
  assert.equal((await api.ask()).text, "Hi");
  assert.deepEqual(api.settled, [null, null, COUNTED]);
  const gone = await mock(t, [reset]);
  assert.equal(await gone.error(), "network: No answer: UND_ERR_SOCKET (after 3 tries)");
});

test("a blank answer and one that the API interrupted are tried again, and their tokens count", async (t) => {
  const json = { responseFormat: "json_object" };
  const api = await mock(t, [answer(" \n\t "), answer("{", {}, "insufficient_system_resource"), answer("{}")], json);
  assert.deepEqual((await api.ask()).json, {});
  assert.deepEqual(api.settled, [COUNTED, COUNTED, COUNTED]);
  const blank = await mock(t, [answer("   ")], json);
  assert.equal(await blank.error(), "blank_output: The answer is blank (after 3 tries)");
  assert.match(await (await mock(t, [answer(null)])).error(), /^blank_output/);
  assert.match(await (await mock(t, [answer("half", {}, "aborted")])).error(), /^truncated: .*\(aborted\).*3 tries/);
});

test("an answer that was cut off is an error for JSON or without a text, and not asked for again", async (t) => {
  const cut = await mock(t, [answer(`{"a":`, {}, "length")], { responseFormat: "json_object" });
  assert.equal(await cut.error(), "truncated: The answer was cut off after 500 tokens (maxTokens)");
  assert.equal(cut.seen.length, 1);
  const onlyThought = await mock(t, [answer("", {}, "length")]);
  assert.match(await onlyThought.error(), /^truncated/);
  assert.equal(onlyThought.seen.length, 1);
  const text = await (await mock(t, [answer("half a sent", {}, "length")])).ask();
  assert.deepEqual([text.text, text.finishReason], ["half a sent", "length"]);
});

test("JSON is read from the redacted text; what is not JSON, or too deep, is an error if JSON was asked for", async (t) => {
  // The second one is hidden by an escape, so that only the parsed value shows it.
  const hidden = String.raw`{"a":"${KEY}","b":"sk\u002dother-secret-123456"}`;
  const { text, json } = await (await mock(t, [answer(hidden)])).ask();
  assert.deepEqual(json, { a: "[REDACTED]", b: "[REDACTED]" });
  assert.equal(text, `{"a":"[REDACTED]","b":"[REDACTED]"}`);
  const plain = await (await mock(t, [answer(`{ "a": 1 }`)])).ask();
  assert.equal(plain.text, `{ "a": 1 }`, "a text without a key stays as it is");
  const told = answer("Hi", { model: `m ${KEY}`, system_fingerprint: KEY }, KEY);
  const { responseModel, systemFingerprint, finishReason } = await (await mock(t, [told])).ask();
  assert.deepEqual([responseModel, systemFingerprint, finishReason], ["m [REDACTED]", "[REDACTED]", "[REDACTED]"]);
  assert.ok(!("json" in (await (await mock(t, [answer("no JSON")])).ask())));

  const asked = { responseFormat: "json_object" };
  assert.equal(
    await (await mock(t, [answer(`Sure! ${KEY}`)], asked)).error(),
    "invalid_json: The answer is not JSON: Sure! [REDACTED]",
  );
  const deep = await mock(t, [answer("[".repeat(100_000) + "]".repeat(100_000))], asked);
  assert.equal(await deep.error(), "invalid_json: The JSON of the answer has more than 500 levels");
  assert.deepEqual(deep.settled, [COUNTED]);
  const page = await mock(t, [status(200, {}, "<html>login</html>")]);
  assert.equal(await page.error(), "invalid_json: This is not the answer of a chat API: <html>login</html>");
});

test("a timeout covers the headers and the body, and is not tried again", async (t) => {
  const check = async (step: Step) => {
    const api = await mock(t, [step], { timeoutMs: 200 });
    // With a signal, as the runner gives it.
    const { signal } = new AbortController();
    assert.match(await api.error({ signal }), /^timeout: No complete answer after \d{3} ms$/);
    assert.equal(api.seen.length, 1);
    assert.deepEqual(api.settled, [null], "nobody knows whether it was billed");
  };
  await Promise.all([check(silent), check(slowBody)]);
});

test("an answer without an end is given up and not tried again", async (t) => {
  const api = await mock(t, [endless]);
  assert.equal(await api.error(), "output_limit: The answer has more than 33554432 bytes");
  assert.equal(api.seen.length, 1);
  assert.deepEqual(api.settled, [null]);
});

test("an abort stops a request, the wait before a retry, and a request that was not sent yet", async (t) => {
  const abortedAfter = async (step: Step, ms: number) => {
    const api = await mock(t, [step]);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    const startedAt = performance.now();
    assert.equal(await api.error({ signal: controller.signal }), "aborted: The request was stopped");
    assert.ok(performance.now() - startedAt < 3000);
    clearTimeout(timer);
    return api;
  };
  assert.deepEqual((await abortedAfter(silent, 100)).settled, [null]);
  assert.equal((await abortedAfter(status(429, { "retry-after": "30" }), 200)).seen.length, 1);

  const never = await mock(t, [answer("Hi")]);
  assert.match(await never.error({ signal: AbortSignal.abort() }), /^aborted/);
  assert.equal(never.seen.length, 0);
  assert.deepEqual(never.settled, [NOTHING]);
});

test("a redirect is refused at once, and the other host does not see the key", async (t) => {
  let asked = 0;
  const other = await listen(t, (_request, response) => {
    asked += 1;
    response.end();
  });
  const api = await mock(t, [status(307, { location: `${other}/chat/completions` })]);
  assert.equal(await api.error(), "network: No answer: unexpected redirect");
  assert.deepEqual([asked, api.seen.length], [0, 1]);
});

test("a key is needed, and line breaks around it do not matter", async (t) => {
  const api = await mock(t, [answer("Hi")]);
  await assert.rejects(api.ask({ env: {} }), {
    name: "ConfigError",
    message: "The variable DEEPSEEK_API_KEY is not set",
  });
  await api.ask({ env: { DEEPSEEK_API_KEY: `${KEY}\r\n` } });
  assert.equal(api.seen[0]?.authorization, `Bearer ${KEY}`);
  // `fetch` refuses this header and quotes it.
  const broken = { DEEPSEEK_API_KEY: `${KEY}\n${KEY}` };
  assert.match(await api.error({ env: broken, redact: createRedactor(broken, []) }), /^network: .*\[REDACTED\]/);
});

test("no request is sent if the budget does not allow it", async (t) => {
  const api = await mock(t, [answer("Hi")]);
  const stop = new Error("over budget");
  await assert.rejects(api.ask({ onRequest: () => Promise.reject(stop) }), stop);
  assert.equal(api.seen.length, 0);
});
