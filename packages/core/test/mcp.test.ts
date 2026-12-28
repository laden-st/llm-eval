import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import {
  createMcpHandler,
  legacyStatelessFallback,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";

import { createRedactor, openMcp, prepareProgram, rankedFiles, targetSchema } from "../src/index.ts";
import type { McpSession, Target } from "../src/index.ts";
import { cleanUp, folderWith, hideKillTools, tempFolder } from "./helpers.ts";
import { bodyOf, KEY, listen, mockServer, serveWeb } from "./mcp-mock.ts";

type McpTarget = Extract<Target, { type: "mcp" }>;

const env = { ...process.env, MCP_KEY: KEY };
const redact = createRedactor(env, ["MCP_KEY"]);
const files = { list: "hits", path: "path" };

function mcpTarget(fields: object): McpTarget {
  const target = targetSchema.parse({
    id: "m",
    type: "mcp",
    tool: "search",
    arguments: { query: "{{query}}", limit: "{{limit}}" },
    timeoutMs: 15_000,
    ...fields,
  });
  assert.ok(target.type === "mcp");
  return target;
}

const input = { query: "src/a.ts", limit: 3 };

async function openStdio(t: TestContext, fields: object = {}): Promise<McpSession> {
  const args = [join(import.meta.dirname, "mcp-mock.ts")];
  const target = mcpTarget({ transport: "stdio", program: "node", args, ...fields });
  assert.ok(target.transport === "stdio");
  const dir = tempFolder(t);
  const program = prepareProgram(target, { root: dir, dir, env, keyNames: ["MCP_KEY"] });
  const session = await openMcp(target, { program, env, redact });
  cleanUp(t, () => session.close());
  return session;
}

async function openHttp(t: TestContext, url: string, fields: object = {}, signal?: AbortSignal): Promise<McpSession> {
  const session = await openMcp(mcpTarget({ transport: "http", url, ...fields }), {
    program: null,
    env,
    redact,
    signal,
  });
  cleanUp(t, () => session.close());
  return session;
}

/** The error of a call, which never has the key in it. */
async function errorOf(work: Promise<unknown>): Promise<string> {
  let seen = "";
  await assert.rejects(work, (error: Error & { code?: string }) => {
    seen = `${error.code ?? error.name}: ${error.message}`;
    return true;
  });
  assert.doesNotMatch(seen, /sk-test/);
  return seen;
}

test("over stdio: one server answers several calls, also at the same time, with the types of the values kept", async (t) => {
  const session = await openStdio(t, { files });
  const outputs = await Promise.all(["src/a.ts", ".\\b.ts"].map((query) => session.call({ query, limit: 3 })));
  assert.deepEqual(
    outputs.map((output) => rankedFiles(output, files)),
    [["src/a.ts"], ["b.ts"]],
  );
  assert.deepEqual(outputs[0]?.json, { hits: [{ path: "src/a.ts" }], limit: 3 });
  assert.equal(outputs[0]?.text, `{"hits":[{"path":"src/a.ts"}],"limit":3}`);
  assert.ok(outputs[0].latencyMs > 0);
});

test("over stdio: the server gets no key, and its cwd is the checked one", async (t) => {
  const { json } = await (await openStdio(t, { tool: "variables" })).call(input);
  const seen = json as Record<string, string>;
  assert.ok(!("MCP_KEY" in seen));
  assert.match(seen["cwd"] ?? "", /llm-eval-/);
});

test("over stdio: isError, wrong arguments and a tool that does not exist are tool_error", async (t) => {
  const wrong = [{ tool: "fail" }, { arguments: { query: 5 } }, { tool: "nothing" }];
  const [failed, args, unknown] = await Promise.all(
    wrong.map(async (fields) => errorOf((await openStdio(t, fields)).call(input))),
  );
  assert.equal(failed, "tool_error: The tool reported an error: No index for [REDACTED]");
  assert.match(args ?? "", /^tool_error: .*query/s);
  assert.match(unknown ?? "", /^tool_error: .*nothing/s);
});

test("the answer of a tool is redacted, and structured content alone is enough", async (t) => {
  const [session, withFiles, other] = await Promise.all([
    openStdio(t, { tool: "plain" }),
    openStdio(t, { tool: "plain", files }),
    openStdio(t, { tool: "structured", files }),
  ]);
  const plain = await session.call(input);
  assert.equal(plain.text, "You said src/a.ts and [REDACTED]");
  assert.ok(!("json" in plain));
  assert.match(await errorOf(withFiles.call(input)), /^invalid_json: The tool did not answer with JSON: You said/);
  const structured = await other.call(input);
  assert.equal(structured.text, `{"hits":[{"path":"src/a.ts"}]}`);
  assert.deepEqual(rankedFiles(structured, files), ["src/a.ts"]);
});

test("the text of an embedded file counts, and an answer without any text is an error", async (t) => {
  const [page, picture] = await Promise.all([openStdio(t, { tool: "page" }), openStdio(t, { tool: "picture" })]);
  assert.equal((await page.call(input)).text, "from a file");
  assert.equal(await errorOf(picture.call(input)), "blank_output: The tool answered without a text, only with: image");
});

test("over stdio: a timeout and an abort end the call, and the session can still be used", async (t) => {
  const slow = await openStdio(t, { tool: "slow", timeoutMs: 3000 });
  assert.equal(await errorOf(slow.call(input)), "timeout: No answer after 3000 ms");
  const controller = new AbortController();
  const startedAt = performance.now();
  const running = errorOf(slow.call(input, controller.signal));
  controller.abort();
  assert.equal(await running, "aborted: The call was stopped");
  assert.ok(performance.now() - startedAt < 1000, "not only after the timeout");
});

test("over stdio: a server that crashes is a network error with its stderr, without the key", async (t) => {
  const session = await openStdio(t, { tool: "crash" });
  assert.match(await errorOf(session.call(input)), /^network: .*Out of memory, \[REDACTED\]$/s);
  assert.match(await errorOf(session.call(input)), /^network: /, "a later call does not hang");
});

test("over stdio: a server that ends and leaves its pipes to a child is noticed, and later calls fail at once", async (t) => {
  const session = await openStdio(t, { tool: "orphan" });
  const startedAt = performance.now();
  const message = await errorOf(session.call(input));
  const [, pid] = /^network: .*child (\d+)$/s.exec(message) ?? [];
  assert.ok(pid, message);
  process.kill(Number(pid), "SIGKILL");
  assert.match(await errorOf(session.call(input)), /^network: /);
  assert.ok(performance.now() - startedAt < 3000, "not only after the timeout of 15 s");
});

test("over stdio: a server that writes without an end does not switch off the timeout", async (t) => {
  const line = JSON.stringify({
    jsonrpc: "2.0",
    method: "notifications/message",
    params: { level: "info", data: "x" },
  });
  const flood = `const many = (${JSON.stringify(line)} + "\\n").repeat(1000);
    const more = () => process.stdout.write(many, more); more();`;
  const startedAt = performance.now();
  assert.match(await errorOf(openStdio(t, { args: ["-e", flood], timeoutMs: 1500 })), /^timeout: /);
  assert.ok(performance.now() - startedAt < 6000);
});

test("over stdio: only whole lines of stderr are quoted", async (t) => {
  // 11 bytes more than is kept, so that the cut is in the middle of the key.
  const long = `process.stderr.write("${KEY}" + " ".repeat(65520) + "\\nlast\\n", () => process.exit(1));`;
  assert.match(await errorOf(openStdio(t, { args: ["-e", long] })), /^network: [^0-9]*: last$/);
  const half = `process.stderr.write("first\\nkey ${KEY.slice(0, 12)}"); setInterval(() => {}, 1000);`;
  assert.equal(
    await errorOf(openStdio(t, { args: ["-e", half], timeoutMs: 1000 })),
    "timeout: No answer after 1000 ms: first",
  );
});

test("over stdio: closing says if something of the server may still be running", async (t) => {
  const target = mcpTarget({ transport: "stdio", program: "node", args: [join(import.meta.dirname, "mcp-mock.ts")] });
  assert.ok(target.transport === "stdio");
  const dir = tempFolder(t);
  const program = prepareProgram(target, { root: dir, dir, env, keyNames: [] });
  const session = await openMcp(target, { program, env, redact });
  hideKillTools(t);
  await assert.rejects(
    session.close(),
    /^Error: The MCP server was stopped, but its child processes may still be running/,
  );
});

test("over stdio: a message above the limit of the SDK ends the server and says why", async (t) => {
  const session = await openStdio(t, { tool: "huge" });
  assert.match(await errorOf(session.call(input)), /^network: .*maximum size/s);
});

test("over stdio: closing ends the server and what it started", async (t) => {
  const session = await openStdio(t, { tool: "child" });
  const pid = Number((await session.call(input)).text);
  process.kill(pid, 0);
  await session.close();
  await session.close();
  await sleep(100);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("over stdio: a server that ends at once, says nothing or is no program", async (t) => {
  const start = (args: string[], fields: object = {}) => openStdio(t, { args, ...fields });
  assert.match(
    await errorOf(start(["-e", `console.error("no config, ${KEY}"); process.exit(1)`])),
    /^network: .*no config, \[REDACTED\]$/s,
  );
  // It says nothing, but it has started a child, which must be gone too when the start has failed.
  const silent = `const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    detached: true, stdio: "ignore" }); console.error("child", child.pid); setInterval(() => {}, 1000);`;
  const message = await errorOf(start(["-e", silent], { timeoutMs: 1500 }));
  const [, pid] = /^timeout: No answer after 1500 ms: child (\d+)$/.exec(message) ?? [];
  assert.ok(pid, message);
  await sleep(100);
  assert.throws(() => process.kill(Number(pid), 0), { code: "ESRCH" });
  const cwd = folderWith(t, { "broken.exe": "this is not a program" });
  const target = mcpTarget({ transport: "stdio", program: "./broken.exe", cwd });
  const program = { file: join(cwd, "broken.exe"), cwd, env: {} };
  assert.match(
    await errorOf(openMcp(target, { program, env, redact })),
    /^ConfigError: Cannot start the server of the target m: [A-Z]+$/,
  );
});

test("over HTTP: result, isError, timeout and the key in the header, with servers of both protocols", async (t) => {
  const check = async (handler: (request: Request) => Promise<Response>) => {
    const keys = new Set<string | undefined>();
    const url = await listen(t, (request, response) => {
      keys.add(request.headers.authorization);
      void serveWeb(handler, request, response);
    });
    const open = (fields: object) => openHttp(t, url, { apiKeyEnv: "MCP_KEY", ...fields });
    assert.deepEqual(rankedFiles(await (await open({ files })).call(input), files), ["src/a.ts"]);
    assert.match(await errorOf((await open({ tool: "fail" })).call(input)), /^tool_error: .*\[REDACTED\]$/);
    const slow = await open({ tool: "slow", timeoutMs: 1000 });
    assert.equal(await errorOf(slow.call(input)), "timeout: No answer after 1000 ms");
    assert.deepEqual([...keys], [`Bearer ${KEY}`]);
  };
  await Promise.all([
    check(createMcpHandler(mockServer, { legacy: "reject" }).fetch),
    check(legacyStatelessFallback(mockServer)),
  ]);
});

test("over HTTP: a session is ended politely", async (t) => {
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => "session-1" });
  await mockServer().connect(transport);
  const ended: unknown[] = [];
  const url = await listen(t, (request, response) => {
    if (request.method === "DELETE") ended.push(request.headers["mcp-session-id"]);
    void serveWeb((one) => transport.handleRequest(one), request, response);
  });
  const session = await openHttp(t, url);
  assert.deepEqual((await session.call(input)).json, { hits: [{ path: "src/a.ts" }], limit: 3 });
  await session.close();
  assert.deepEqual(ended, ["session-1"]);
});

test("over HTTP: an answer that is not of the protocol is not quoted, and one without an end is given up", async (t) => {
  const json = { "content-type": "application/json" };
  const broken = await listen(t, (_request, response) => response.writeHead(200, json).end(`${KEY} is wrong`));
  assert.equal(await errorOf(openHttp(t, broken)), "invalid_json: The answer is not one of the MCP protocol");
  const endless = await listen(t, (_request, response) => {
    const more = () => {
      while (!response.destroyed && response.write(" ".repeat(1024 * 1024)));
    };
    response.writeHead(200, json).on("drain", more);
    more();
  });
  assert.equal(await errorOf(openHttp(t, endless)), "output_limit: The answer has more than 33554432 bytes");
});

test("over HTTP: an abort stops the first question, and one before it asks nothing", async (t) => {
  let asked = 0;
  const url = await listen(t, () => {
    asked += 1;
  });
  const startedAt = performance.now();
  assert.equal(await errorOf(openHttp(t, url, {}, AbortSignal.timeout(300))), "aborted: The call was stopped");
  assert.ok(performance.now() - startedAt < 2000, "not only after the timeout of 15 s");
  assert.equal(asked, 1);
  assert.equal(await errorOf(openHttp(t, url, {}, AbortSignal.abort())), "aborted: The call was stopped");
  assert.equal(asked, 1);
});

test("over HTTP: the timeout of a call says that its stream was broken, without a part of the key", async (t) => {
  const handler = legacyStatelessFallback(mockServer);
  const streams = {
    wrong: `data: ${KEY} is not JSON\n\n`,
    cut: ": nothing\n\n",
  };
  const messages = await Promise.all(
    Object.values(streams).map(async (stream) => {
      const url = await listen(t, async (request, response) => {
        // The first question is refused, so that the client uses the protocol of 2025.
        const body = request.method === "POST" ? await bodyOf(request) : "";
        if (!body.includes("tools/call")) {
          const headers = Object.entries(request.headers).map(([name, value]): [string, string] => [
            name,
            String(value),
          ]);
          const { method = "GET" } = request;
          const answer = await handler(new Request("http://x/", { method, headers, ...(body !== "" && { body }) }));
          response.writeHead(answer.status, Object.fromEntries(answer.headers)).end(await answer.text());
          return;
        }
        response.writeHead(200, { "content-type": "text/event-stream" }).write(stream, () => {
          if (stream === streams.cut) request.socket.destroy();
        });
      });
      return errorOf((await openHttp(t, url, { timeoutMs: 1000 })).call(input));
    }),
  );
  assert.equal(messages[0], "timeout: No answer after 1000 ms: The answer is not one of the MCP protocol");
  assert.match(messages[1] ?? "", /^timeout: No answer after 1000 ms: SSE stream disconnected/);
});

test("over HTTP: a redirect is refused, and the other host is not asked", async (t) => {
  let asked = 0;
  const other = await listen(t, (_request, response) => {
    asked += 1;
    response.end();
  });
  const url = await listen(t, (_request, response) => response.writeHead(307, { location: other }).end());
  assert.match(await errorOf(openHttp(t, url, { apiKeyEnv: "MCP_KEY" })), /^network: .*redirect/s);
  assert.equal(asked, 0);
});

test("over HTTP: an error that repeats the key, a server that is down, and a variable that is not set", async (t) => {
  const url = await listen(t, (request, response) =>
    response.writeHead(500).end(`Bad key ${request.headers.authorization}`),
  );
  assert.match(await errorOf(openHttp(t, url, { apiKeyEnv: "MCP_KEY" })), /500.*\[REDACTED\]/s);
  assert.match(await errorOf(openHttp(t, "http://127.0.0.1:9")), /^network: /);
  assert.equal(
    await errorOf(openHttp(t, url, { apiKeyEnv: "NOT_SET" })),
    "ConfigError: The variable NOT_SET is not set",
  );
});
