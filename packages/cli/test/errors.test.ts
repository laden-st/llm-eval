import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { CASES, chatApi, KEY, llmEval, start, storedRun, suiteFolder } from "./mock.ts";

test("mistakes give 2 and a message without a stack, and nothing is made or asked", async (t) => {
  const api = await chatApi(t, () => "yes");
  const folder = suiteFolder(t, api.baseUrl);
  writeFileSync(join(folder, "broken.yaml"), "name: x\ntargets: []\n");
  const suite = JSON.parse(readFileSync(join(folder, "v1.yaml"), "utf8")) as object;
  const cases = [{ id: "no-text\nError: forged", input: { question: "q" } }];
  writeFileSync(join(folder, "forged.yaml"), JSON.stringify({ ...suite, dataset: undefined, cases }));
  const mistakes: [string[], RegExp][] = [
    [[], /A command is missing[\s\S]*Usage: llm-eval/],
    [["constructor"], /There is no command constructor/],
    [["run", "nowhere.yaml"], /nowhere\.yaml/],
    [["run", "broken.yaml"], /broken\.yaml/],
    [["run", "v1.yaml", "--max-cost", "NaN"], /--max-cost must be an amount/],
    [["run", "v1.yaml", "--root", "no-folder"], /--root is no folder: no-folder/],
    [["run", "v1.yaml", `--${KEY}`], /\[REDACTED\]/],
    [["estimate", "v1.yaml", "--target", `x\u001b[2J${KEY}`], /There is no target x\\u001b\[2J\[REDACTED\]/],
    [["estimate", "v1.yaml", "--baseline", "latest"], /no completed run of mock suite/],
    [["estimate", "v1.yaml", "--baseline", "1"], /There is no run 1, because there is no database/],
    [["run", "v1.yaml", "--baseline", "latest"], /no completed run of mock suite/],
    [["run", "v1.yaml", "--baseline", "1"], /There is no run 1, because there is no database/],
    [["run", "v1.yaml", "--target", "x"], /There is no target x/],
    [["run", "v1.yaml", "--k", "101"], /k must be a whole number from 1 to 100/],
    [["run", "forged.yaml"], /no-text\n {2}Error: forged/],
    [["compare", "1", "2"], /There is no database .*llm-eval\.db/],
    [["export", "1", "--db", "typo.db"], /There is no database .*typo\.db/],
    [["serve"], /There is no database .*llm-eval\.db/],
    [["serve", "--db", "typo.db", "--port", "0"], /There is no database .*typo\.db/],
    [["serve", "--root", "no-folder"], /--root is no folder: no-folder/],
    [["serve", "--port", "65536"], /--port must be a whole number from 0 to 65535, not "65536"/],
    [["serve", "1"], /Expected only flags, got 1 arguments/],
  ];
  const all = await Promise.all(mistakes.map(([args]) => llmEval(folder, args)));
  for (const [index, { code, stdout, stderr }] of all.entries()) {
    const [args, message] = mistakes[index] ?? [];
    assert.deepEqual([code, stdout], [2, ""], `${args}: ${stderr}`);
    assert.match(stderr, /^Error: /);
    assert.match(stderr, message ?? /never/);
    assert.doesNotMatch(stderr, /\n\s+at |node:internal/);
  }
  assert.equal(api.asked.length, 0);
  for (const name of [".llm-eval", "no-folder", "typo.db"]) assert.ok(!existsSync(join(folder, name)), name);

  const unset = await llmEval(folder, ["run", "v1.yaml"], { env: { DEEPSEEK_API_KEY: "" } });
  assert.equal(unset.code, 2);
  assert.match(unset.stderr, /The variable DEEPSEEK_API_KEY is not set/);
  for (const { code, stdout, stderr } of await Promise.all(
    [["run", "--help"], ["-h"], ["run", "-h"]].map((args) => llmEval(folder, args)),
  )) {
    assert.deepEqual([code, stderr], [0, ""]);
    assert.match(stdout, /^Usage: llm-eval/);
  }
});

test("a key without a known form is found by the name that the suite or the stored run gives", async (t) => {
  const secret = "correct horse battery";
  const api = await chatApi(t, () => `no, ${secret}`);
  const folder = suiteFolder(t, api.baseUrl, { k: 1 });
  const suite = readFileSync(join(folder, "v1.yaml"), "utf8").replaceAll("DEEPSEEK_API_KEY", "MY_PROVIDER");
  writeFileSync(join(folder, "own.yaml"), suite);
  const now = { env: { MY_PROVIDER: secret } };

  // Stored while the variable had another value, so the text is in the database.
  const before = await llmEval(folder, ["run", "own.yaml", "--label", secret], {
    env: { MY_PROVIDER: "another value" },
  });
  assert.ok(before.stdout.includes(`the answer: no, ${secret}`), "nobody could know it then");
  const later = [
    ["export", "1"],
    ["export", "1", "--format", "json"],
    ["export", "1", "--format", "markdown"],
    ["compare", "1", "1"],
  ];
  const shown = await Promise.all(later.map((args) => llmEval(folder, args, now)));
  for (const { code, stdout } of shown) {
    assert.equal(code, 0);
    assert.ok(stdout.includes("REDACTED") && !stdout.includes(secret), stdout);
  }

  const file = join(folder, "clean.db");
  const args = ["run", "own.yaml", "--label", secret, "--db", file, "--target", "flash"];
  const { stdout, stderr } = await llmEval(folder, args, now);
  assert.match(stdout, /label +\[REDACTED\]\n/);
  assert.match(stdout, /the answer: no, \[REDACTED\]\n/);
  for (const output of [stdout, stderr, readFileSync(file, "latin1")]) assert.ok(!output.includes(secret));
});

test("a year without a list of holidays is said by estimate and by run", async (t) => {
  const api = await chatApi(t, () => "yes");
  const folder = suiteFolder(t, api.baseUrl, { k: 1 });
  const now = "2031-01-06T12:00:00Z";
  const both = await Promise.all(["estimate", "run"].map((command) => llmEval(folder, [command, "v1.yaml"], { now })));
  for (const { code, stderr } of both) {
    assert.equal(code, 0);
    assert.equal(stderr.split("Warning: The list of holidays does not have the year 2031").length, 2, "once");
  }
});

test("a closed stderr does not end a run", async (t) => {
  const api = await chatApi(t, () => "yes");
  const folder = suiteFolder(t, api.baseUrl);
  const { child, ended } = start(folder, ["run", "v1.yaml"]);
  child.stderr?.destroy();
  const [[code]] = await Promise.all([once(child, "exit"), assert.rejects(ended, /Premature close/)]);
  assert.deepEqual([code, storedRun(folder, 1).status, api.asked.length], [0, "completed", CASES * 3]);
});

test("a closed pipe is no regression: the exit code is not 1", async (t) => {
  const api = await chatApi(t, () => "yes".repeat(100_000));
  const folder = suiteFolder(t, api.baseUrl, { k: 1 });
  await llmEval(folder, ["run", "v1.yaml"]);
  const { child, ended } = start(folder, ["export", "1", "--format", "json"]);
  child.stdout?.destroy();
  const [[code]] = await Promise.all([once(child, "exit"), assert.rejects(ended, /Premature close/)]);
  assert.equal(code, 3);
});
