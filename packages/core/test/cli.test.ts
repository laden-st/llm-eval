import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { callCli, createRedactor, prepareProgram, rankedFiles, TargetError, targetSchema } from "../src/index.ts";
import type { Case } from "../src/index.ts";
import { folderWith, hideKillTools } from "./helpers.ts";
import { KEY } from "./mcp-mock.ts";

const env = { ...process.env, DEEPSEEK_API_KEY: KEY };
const redact = createRedactor(env, ["DEEPSEEK_API_KEY"]);

function run(t: TestContext, source: string, fields: object = {}, input: Case["input"] = {}, signal?: AbortSignal) {
  const target = targetSchema.parse({ id: "tool", type: "cli", program: "node", args: ["main.mjs"], ...fields });
  assert.ok(target.type === "cli");
  const dir = folderWith(t, { "main.mjs": source });
  const program = prepareProgram(target, { root: dir, dir, env, keyNames: ["DEEPSEEK_API_KEY"] });
  return callCli(target, input, { program, redact, signal });
}

async function errorOf(work: Promise<unknown>): Promise<string> {
  const error: unknown = await work.then(
    () => assert.fail("no error"),
    (reason: unknown) => reason,
  );
  assert.ok(error instanceof TargetError, String(error));
  assert.doesNotMatch(error.message, /sk-test/);
  return `${error.code}: ${error.message}`;
}

test("a value of the dataset arrives as one argument, and the files are read from the JSON", async (t) => {
  const source = "console.log(JSON.stringify({ hits: [{ path: process.argv[3] }], n: process.argv.length }));";
  const files = { list: "hits", path: "path" };
  const commands = { find: { args: ["main.mjs", "--", "{{query}}"], files } };
  const output = await run(t, source, { args: undefined, commands }, { command: "find", query: "; echo PWNED" });
  assert.deepEqual(output.json, { hits: [{ path: "; echo PWNED" }], n: 4 });
  assert.deepEqual(rankedFiles(output, files), ["; echo PWNED"]);
  assert.equal(output.text, `{"hits":[{"path":"; echo PWNED"}],"n":4}\n`);
  assert.ok(output.latencyMs > 0);
});

test("a program that prints no JSON is an answer, unless the target has files", async (t) => {
  const source = `console.log("Found nothing, ${KEY}")`;
  const output = await run(t, source);
  assert.equal(output.text, "Found nothing, [REDACTED]\n");
  assert.ok(!("json" in output));
  assert.equal(
    await errorOf(run(t, source, { files: { list: "", path: "path" } })),
    "invalid_json: The program did not print JSON: Found nothing, [REDACTED]",
  );
});

test("an exit code, a timeout, too much output and an abort are errors without the key", async (t) => {
  const says = `console.error("Cannot log in with ${KEY}");`;
  const stays = `${says} setInterval(() => {}, 1000);`;
  assert.equal(
    await errorOf(run(t, `${says} process.exitCode = 3;`)),
    "exit_code: The program ended with 3: Cannot log in with [REDACTED]",
  );
  assert.equal(
    await errorOf(run(t, stays, { timeoutMs: 1000 })),
    "timeout: The program was stopped after 1000 ms: Cannot log in with [REDACTED]",
  );
  assert.equal(
    await errorOf(
      run(t, `${says} console.log("x".repeat(1000)); setInterval(() => {}, 1000);`, { maxOutputBytes: 500 }),
    ),
    "output_limit: The program was stopped after 500 bytes of output",
  );
  assert.equal(await errorOf(run(t, stays, {}, {}, AbortSignal.timeout(500))), "aborted: The program was stopped");
});

test("an unfinished line of stderr is not quoted, because half a key in it would not be redacted", async (t) => {
  const source = `process.stderr.write("first\\nlog in with ${KEY.slice(0, 12)}"); setInterval(() => {}, 1000);`;
  const message = await errorOf(run(t, source, { timeoutMs: 1000 }));
  assert.equal(message, "timeout: The program was stopped after 1000 ms: first");
});

test("the message says if child processes may still be running", async (t) => {
  hideKillTools(t);
  const message = await errorOf(run(t, "setInterval(() => {}, 1000)", { timeoutMs: 1000 }));
  assert.match(message, /^timeout: .* after 1000 ms, but its child processes may still be running \(\w+: ENOENT\)$/);
});

test("a limit for the output that Node could not keep is refused", () => {
  const target = { id: "tool", type: "cli", program: "node", args: [], maxOutputBytes: 1e9 };
  assert.match(targetSchema.safeParse(target).error?.message ?? "", /maxOutputBytes/);
});

test("a long stderr is redacted before it is cut", async (t) => {
  // The cut at 1000 characters from the end is in the middle of the key.
  const source = `console.error("start ${KEY}" + "x".repeat(990)); process.exitCode = 1;`;
  const message = await errorOf(run(t, source));
  assert.match(message, /^exit_code: The program ended with 1: \.\.\..*x{990}$/);
  assert.doesNotMatch(message, /secret|123456/);
});

test("the place of the files: a root list, nested names, and answers that do not fit", () => {
  const json = { result: { hits: [{ file: { path: ".\\src\\a.ts" } }, { file: { path: "src/a.ts" } }] } };
  assert.deepEqual(rankedFiles({ json }, { list: "result.hits", path: "file.path" }), ["src/a.ts", "src/a.ts"]);
  assert.deepEqual(rankedFiles({ json: [{ path: "a" }] }, { list: "", path: "path" }), ["a"]);
  assert.deepEqual(rankedFiles({ json: [] }, { list: "", path: "path" }), []);
  const wrong: [unknown, string, RegExp][] = [
    [undefined, "", /no list at its root/],
    [{ error: "x" }, "hits", /no list at hits/],
    [{ hits: null }, "hits", /no list at hits/],
    [{}, "constructor", /no list at constructor/],
    [[{ path: "a" }, { path: 5 }], "", /Entry 2 of the list has no text at path/],
    [[null], "", /Entry 1/],
  ];
  for (const [value, list, message] of wrong) {
    assert.throws(() => rankedFiles({ json: value }, { list, path: "path" }), { code: "invalid_json", message });
  }
});
