import assert from "node:assert/strict";
import { connect } from "node:net";
import { text } from "node:stream/consumers";
import { test } from "node:test";

import { createApp } from "../src/app.ts";
import { watchChanges } from "../src/changes.ts";
import { addRun, ask, forAll, newStore, serve } from "./helpers.ts";
import type { Answer } from "./helpers.ts";

function assertGuarded({ status, headers }: Answer, what: string): void {
  const policy = headers["content-security-policy"];
  assert.ok(typeof policy === "string", what);
  assert.match(policy, /^default-src 'none'; script-src 'self'; /, what);
  assert.match(policy, /frame-ancestors 'none'$/, what);
  assert.doesNotMatch(policy, /unsafe|\*|http|data:/, what);
  assert.equal(headers["x-content-type-options"], "nosniff", what);
  assert.equal(headers["referrer-policy"], "no-referrer", what);
  assert.equal(headers["x-frame-options"], "DENY", what);
  assert.equal(headers["cross-origin-resource-policy"], "same-origin", what);
  const cors = Object.keys(headers).filter((name) => name.startsWith("access-control-"));
  assert.deepEqual(cors, [], `${what} (${status})`);
}

test("only our own Host is answered, with the right port", async (t) => {
  const store = newStore(t);
  addRun(store, { one: "+" });
  const { url } = await serve(t, store);
  const { port } = new URL(url);
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  const status = async (host: string) => {
    const answer = await ask(url, "/api/runs", { headers: { Host: host } });
    assertGuarded(answer, host);
    assert.equal(answer.headers["cache-control"], answer.status === 400 ? undefined : "no-store", host);
    if (answer.status !== 200) assert.ok(!answer.body.includes("mock"), host);
    return answer.status;
  };
  await forAll([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`], async (host) => {
    assert.equal(await status(host), 200, host);
  });
  const foreign = [
    "evil.example",
    `evil.example:${port}`,
    "127.0.0.1",
    "localhost",
    `localhost:${Number(port) - 1}`,
    `127.0.0.1.evil.example:${port}`,
    `localhost.:${port}`,
    `0.0.0.0:${port}`,
    `127.0.0.2:${port}`,
  ];
  await forAll(foreign, async (host) => {
    assert.equal(await status(host), 403, host);
  });
  // The adapter refuses this one by itself.
  assert.equal(await status(`evil@127.0.0.1:${port}`), 400);
});

test("the Host header counts, not the address in the first line, and a request without Host is refused", async (t) => {
  const store = newStore(t);
  const { url } = await serve(t, store);
  const { port } = new URL(url);
  const raw = (lines: string[]) => {
    const socket = connect(Number(port), "127.0.0.1");
    socket.end(`${lines.join("\r\n")}\r\n\r\n`);
    return text(socket);
  };
  const absolute = `GET http://127.0.0.1:${port}/api/runs HTTP/1.1`;
  assert.match(await raw([absolute, "Host: evil.example", "Connection: close"]), /^HTTP\/1\.1 403 /);
  assert.match(await raw(["GET /api/runs HTTP/1.0"]), /^HTTP\/1\.1 40[03] /);
  assert.match(await raw(["GET /api/runs HTTP/1.1", "Connection: close"]), /^HTTP\/1\.1 400 /);
});

test("a foreign Origin is refused, our own is not", async (t) => {
  const { url } = await serve(t, newStore(t));
  const { port } = new URL(url);
  const status = async (path: string, origin: string) => {
    const answer = await ask(url, path, { headers: { Origin: origin } });
    assertGuarded(answer, origin);
    return answer.status;
  };
  await forAll(["127.0.0.1", "localhost", "[::1]"], async (name) => {
    assert.equal(await status("/api/runs", `http://${name}:${port}`), 200, name);
  });
  const foreign = [
    "null",
    "",
    "http://evil.example",
    `http://evil.example:${port}`,
    `https://127.0.0.1:${port}`,
    `http://127.0.0.1:${Number(port) - 1}`,
    `http://127.0.0.1:${port}.evil.example`,
  ];
  await forAll(foreign, async (origin) => {
    assert.equal(await status("/api/runs", origin), 403, origin);
    assert.equal(await status("/api/events", origin), 403, origin);
    assert.equal(await status("/", origin), 403, origin);
  });
});

test("everything but GET is 405, on every path, and a preflight gets no permission", async (t) => {
  const { url } = await serve(t, newStore(t));
  const { host } = new URL(url);
  const paths = ["/api/runs", "/api/runs/1", "/api/events", "/api/unknown", "/"];
  const methods = ["POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"];
  const all = methods.flatMap((method) => paths.map((path) => ({ method, path })));
  await forAll(all, async ({ method, path }) => {
    const answer = await ask(url, path, { method, headers: { Origin: `http://${host}` } });
    assert.deepEqual([answer.status, answer.headers.allow], [405, "GET"], `${method} ${path}`);
    assertGuarded(answer, `${method} ${path}`);
  });
  const foreign = await ask(url, "/api/runs", { method: "POST", headers: { Host: "evil.example" } });
  assert.equal(foreign.status, 403);
});

test("an unexpected error is told to the terminal and not to the client", async (t) => {
  const store = newStore(t);
  addRun(store, { one: "+" });
  store.db.exec("UPDATE runs SET target_json = 'no JSON, but a secret'");
  const { url, errors } = await serve(t, store);
  const answer = await ask(url, "/api/runs");
  assert.equal(answer.status, 500);
  assertGuarded(answer, "500");
  assert.match(answer.body, /^\{"error":"Unexpected error\./);
  assert.ok(!answer.body.includes("JSON"));
  assert.equal(errors.length, 1);
  assert.ok(errors[0] instanceof SyntaxError);
});

test("the server cannot write to the database, and one that did not start leaves it as it was", async (t) => {
  const store = newStore(t);
  addRun(store, { one: "+" });
  const { url } = await serve(t, newStore(t));
  await assert.rejects(serve(t, { ...store, port: Number(new URL(url).port) }), { code: "EADDRINUSE" });
  store.db.exec("UPDATE runs SET label = 'still writable'");
  await serve(t, store);
  assert.throws(() => store.db.exec("DELETE FROM runs"), /readonly/);
});

test("the API refuses what another site asks for without an Origin, such as a picture", async (t) => {
  const { url } = await serve(t, newStore(t));
  const status = async (path: string, site: string) =>
    (await ask(url, path, { headers: { "Sec-Fetch-Site": site, "Sec-Fetch-Mode": "no-cors" } })).status;
  await forAll(["/api/runs", "/api/events", "/api/unknown"], async (path) => {
    assert.deepEqual([await status(path, "cross-site"), await status(path, "same-site")], [403, 403], path);
  });
  // Our own page, and an address that the user has typed.
  assert.deepEqual([await status("/api/runs", "same-origin"), await status("/api/runs", "none")], [200, 200]);
  // A link on another site may lead to the UI, which is not built here.
  assert.equal(await status("/", "cross-site"), 503);
});

function onError(error: unknown): void {
  assert.fail(String(error));
}

test("on port 80, Host and Origin are right without a port, as a browser sends them", async (t) => {
  const { db } = newStore(t);
  const app = createApp({ db, env: {}, port: 80, webRoot: "none", changes: watchChanges(db, 500, onError), onError });
  const status = async (headers: Record<string, string>) => (await app.request("/api/runs", { headers })).status;
  assert.equal(await status({ Host: "127.0.0.1", Origin: "http://127.0.0.1" }), 200);
  assert.equal(await status({ Host: "localhost", Origin: "http://localhost" }), 200);
  assert.equal(await status({ Host: "127.0.0.1:4173" }), 403);
  assert.equal(await status({ Host: "evil.example" }), 403);
});
