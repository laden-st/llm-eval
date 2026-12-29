import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import type { ListedRun } from "@llm-eval/server";

import { chatApi, llmEval, start, suiteFolder } from "./mock.ts";
import type { StartOptions } from "./mock.ts";

/** Starts `serve` on a free port and waits for its address, which it says on `stderr`. */
async function serving(folder: string, options?: StartOptions) {
  const { child, ended } = start(folder, ["serve", "--port", "0"], options);
  assert.ok(child.stderr);
  let said = "";
  child.stderr.on("data", (chunk: Buffer) => (said += chunk.toString()));
  const address = async (): Promise<string> => {
    const [url] = /http:\/\/127\.0\.0\.1:\d+\//.exec(said) ?? [];
    if (url !== undefined) return url;
    assert.ok(child.stderr);
    await Promise.race([
      once(child.stderr, "data", { signal: AbortSignal.timeout(20_000) }),
      ended.then(({ stderr }) => assert.fail(`serve has ended: ${stderr}`)),
    ]);
    return address();
  };
  const stop = async () => {
    if (process.platform === "win32") child.send("SIGINT");
    else child.kill("SIGINT");
    return ended;
  };
  return { url: await address(), stop };
}

test("serve shows runs, tells about one that another process makes, and ends cleanly with an open stream", async (t) => {
  const api = await chatApi(t, () => "yes");
  const folder = suiteFolder(t, api.baseUrl, { k: 1 });
  assert.equal((await llmEval(folder, ["run", "v1.yaml"])).code, 0);
  const { url, stop } = await serving(folder);
  const runs = async () => (await (await fetch(`${url}api/runs`)).json()) as ListedRun[];
  assert.deepEqual(
    (await runs()).map(({ run }) => [run.id, run.status]),
    [[1, "completed"]],
  );

  const events = await fetch(`${url}api/events`);
  assert.ok(events.body);
  const reader = events.body.pipeThrough(new TextDecoderStream()).getReader();
  const [{ value }] = await Promise.all([reader.read(), llmEval(folder, ["run", "v2.yaml"])]);
  assert.match(value ?? "", /^event: change\ndata: \d+\n\n/);
  assert.deepEqual(
    (await runs()).map(({ run }) => [run.id, run.status]),
    [
      [2, "completed"],
      [1, "completed"],
    ],
  );

  // The stream is still open: if serve waited for its end, the process would go on for ever. It is cut, which is an error for us.
  const cut = assert.rejects(reader.closed);
  const { code, stdout, stderr } = await stop();
  await cut;
  assert.deepEqual([code, stdout], [0, ""]);
  assert.match(stderr, /^llm-eval is at http:\/\/127\.0\.0\.1:\d+\/ and only reads\. Press Ctrl\+C to stop\n$/);
  // SQLite takes the -wal away when the last connection is closed as it should be.
  assert.ok(!existsSync(join(folder, ".llm-eval", "llm-eval.db-wal")));
  await assert.rejects(fetch(url));
});

test("the key of the environment is in no answer of serve", async (t) => {
  const secret = "correct horse battery";
  const api = await chatApi(t, () => `yes, ${secret}`);
  const folder = suiteFolder(t, api.baseUrl, { k: 1 });
  // Stored while the variable had another value.
  await llmEval(folder, ["run", "v1.yaml"]);
  const { url, stop } = await serving(folder, { env: { DEEPSEEK_API_KEY: secret } });
  const body = await (await fetch(`${url}api/runs/1/cases/case-00`)).text();
  assert.ok(body.includes("yes, [REDACTED]") && !body.includes(secret));
  assert.equal((await stop()).code, 0);
});

test("what serve says about an error is redacted with the names of the stored runs", async (t) => {
  const secret = "correct horse battery";
  const api = await chatApi(t, () => "yes");
  const folder = suiteFolder(t, api.baseUrl, { k: 1 });
  const suite = readFileSync(join(folder, "v1.yaml"), "utf8").replaceAll("DEEPSEEK_API_KEY", "MY_PROVIDER");
  writeFileSync(join(folder, "own.yaml"), suite);
  const options = { env: { MY_PROVIDER: secret } };
  await llmEval(folder, ["run", "own.yaml"], options);
  const { url, stop } = await serving(folder, options);
  // A trigger for an error with the secret in its text: SQLite names the function that it does not know.
  using db = new DatabaseSync(join(folder, ".llm-eval", "llm-eval.db"));
  db.exec(`ALTER TABLE judge_calls RENAME TO old; CREATE VIEW judge_calls AS SELECT * FROM "${secret}"`);
  const answer = await fetch(`${url}api/runs/1`);
  assert.equal(answer.status, 500);
  assert.ok(!(await answer.text()).includes(secret));
  const { stderr } = await stop();
  assert.match(stderr, /Unexpected error: .*\[REDACTED\]/);
  assert.ok(!stderr.includes(secret), stderr);
});

test("a port that another program uses gives 2 and a message", async (t) => {
  const api = await chatApi(t, () => "yes");
  const folder = suiteFolder(t, api.baseUrl, { k: 1 });
  await llmEval(folder, ["run", "v1.yaml"]);
  const other = createServer();
  other.listen(0, "127.0.0.1");
  await once(other, "listening");
  t.after(() => other.close());
  const { port } = other.address() as AddressInfo;
  const { code, stdout, stderr } = await llmEval(folder, ["serve", "--port", String(port)]);
  assert.deepEqual([code, stdout], [2, ""]);
  assert.equal(stderr, `Error: Cannot listen on port ${port}: another program uses it. Choose one with --port\n`);
});
