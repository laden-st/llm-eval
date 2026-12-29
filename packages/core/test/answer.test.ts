import assert from "node:assert/strict";
import { test } from "node:test";
import { gzipSync } from "node:zlib";

import { limitedFetch } from "../src/targets/answer.ts";
import { listen } from "./mcp-mock.ts";

test("a packed answer comes unpacked, without the headers that described the packed one", async (t) => {
  const body = JSON.stringify({ text: "a".repeat(5000) });
  const url = await listen(t, (_request, response) => {
    const packed = gzipSync(body);
    const headers = { "content-encoding": "gzip", "content-length": packed.length, "retry-after": "3" };
    response.writeHead(429, headers).end(packed);
  });
  const response = await limitedFetch(url);
  assert.equal(await response.text(), body);
  assert.equal(response.headers.get("content-encoding"), null);
  assert.equal(response.headers.get("content-length"), null);
  assert.deepEqual([response.status, response.headers.get("retry-after")], [429, "3"], "the rest is kept");
});
