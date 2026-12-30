import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { IncomingMessage, RequestListener, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";

import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

export const KEY = "sk-test-secret-123456";

const text = (value: unknown) => ({
  content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value) }],
});

/** The same tools over stdio and over HTTP. */
export function mockServer(): McpServer {
  const server = new McpServer({ name: "mock", version: "1.0.0" });
  const query = { inputSchema: z.object({ query: z.string(), limit: z.number().default(10) }) };
  server.registerTool("search", query, ({ query: path, limit }) => text({ hits: [{ path }], limit }));
  server.registerTool("structured", query, ({ query: path }) => ({
    content: [],
    structuredContent: { hits: [{ path }] },
  }));
  server.registerTool("plain", query, ({ query: said }) => text(`You said ${said} and ${KEY}`));
  server.registerTool("fail", query, () => ({ ...text(`No index for ${KEY}`), isError: true }));
  server.registerTool("slow", query, () => new Promise<never>(() => {}));
  server.registerTool("variables", query, () => text({ ...process.env, cwd: process.cwd() }));
  server.registerTool("crash", query, () => {
    process.stderr.write(`Out of memory, ${KEY}\n`, () => process.exit(7));
    return new Promise<never>(() => {});
  });
  server.registerTool("page", query, () => ({
    content: [{ type: "resource" as const, resource: { uri: "file:///a", text: "from a file" } }],
  }));
  server.registerTool("picture", query, () => ({
    content: [{ type: "image" as const, data: "AAAA", mimeType: "image/png" }],
  }));
  server.registerTool("orphan", query, () => {
    // The child holds the pipes of this server open after its end.
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "inherit" });
    process.stderr.write(`child ${child.pid}\n`, () => process.exit(7));
    return new Promise<never>(() => {});
  });
  server.registerTool("huge", query, () => text("x".repeat(11 * 1024 * 1024)));
  server.registerTool("child", query, () => {
    // Detached, so that on Windows it does not end by itself together with its parent.
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
    return text(String(child.pid));
  });
  return server;
}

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

/** A local HTTP server that is closed after the test. */
export async function listen(t: TestContext, listener: RequestListener): Promise<string> {
  const server: Server = createServer(listener);
  const port = await listenOnFreePort(server);
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${port}`;
}

export async function bodyOf(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** Serves a handler that is written for the `Request` and `Response` of the web. */
export async function serveWeb(
  handler: (request: Request) => Promise<Response>,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const { method = "GET", url = "/", headers } = request;
  const body = method === "POST" ? await bodyOf(request) : undefined;
  const answer = await handler(
    new Request(`http://${headers.host}${url}`, {
      method,
      headers: Object.entries(headers).map(([name, value]): [string, string] => [name, String(value)]),
      ...(body !== undefined && { body }),
    }),
  );
  response.writeHead(answer.status, Object.fromEntries(answer.headers));
  if (answer.body) for await (const chunk of answer.body) response.write(chunk);
  response.end();
}

// Started as a program by the tests over stdio.
if (process.argv[1] === import.meta.filename) serveStdio(mockServer);
