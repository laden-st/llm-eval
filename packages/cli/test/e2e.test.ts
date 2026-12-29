import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { openDatabase } from "@llm-eval/core";
import type { Comparison, RunSummary, StoredRun } from "@llm-eval/core";

import { CASES, chatApi, COST_NUSD, judgeIn, KEY, llmEval, storedRun, suiteFolder, tempFolder } from "./mock.ts";
import type { Reply } from "./mock.ts";

const HOSTILE = `no\u001b[31m red \r\u0007| a | b |\n| c | ${KEY}`;

/** Version 1 fails in case 20 and is flaky in 21. Version 2 is worse in 0 and 1, better in 20, and an error in 22. */
const twoVersions: Reply = ({ version, index, before }) => {
  if (index === 21) return before === 0 ? "no" : "yes";
  if (version === "v1") return index === 20 ? "no" : "yes";
  if (index === 22) return 400;
  return index <= 1 ? HOSTILE : "yes";
};

/** The rows of the tables in a Markdown text, by their first cell. A `|` that belongs to a cell has a backslash before it. */
function markdownRows(markdown: string): Map<string, string[]> {
  const rows = new Map<string, string[]>();
  for (const block of markdown.split(/\n{2,}/).filter((one) => one.startsWith("|"))) {
    const lines = block
      .trimEnd()
      .split("\n")
      .map((line) => {
        assert.match(line, /^\| .* \|$/);
        return line.slice(2, -2).split(/(?<!\\) \| /);
      });
    const [head, dashes] = lines;
    assert.ok(head && dashes?.every((cell) => cell === "---"), "a head and a line of ---");
    for (const cells of lines) assert.equal(cells.length, head.length, cells.join(" | "));
    for (const [name = "", ...cells] of lines.slice(2)) rows.set(name, cells);
  }
  return rows;
}

interface Exported {
  run: StoredRun;
  summary: RunSummary;
  compared: Compared;
}

interface Compared {
  a: { run: Omit<StoredRun, "cases">; summary: RunSummary };
  b: { run: Omit<StoredRun, "cases">; summary: RunSummary };
  comparison: Comparison;
}

test("24 cases in two versions: estimate, run, run --baseline, compare and export", async (t) => {
  const api = await chatApi(t, twoVersions);
  const folder = suiteFolder(t, api.baseUrl, { graders: [{ type: "contains" }, judgeIn(api.baseUrl)] });
  const file = join(folder, ".llm-eval", "llm-eval.db");

  const before = await llmEval(folder, ["estimate", "v1.yaml", "--max-cost", "0.01"]);
  assert.deepEqual([before.code, before.stderr, api.asked.length], [0, "", 0]);
  assert.match(before.stdout, /^Estimate for mock suite\n/);
  assert.match(before.stdout, /upper bound of the API requests, USD +\d+\.\d{2,9}\n/);
  assert.match(before.stdout, /last completed run, USD +there is none/);
  assert.match(before.stdout, /above --max-cost/);
  assert.ok(!existsSync(file), "an estimate makes no database");

  // Open during the runs, so that the -wal is not moved into the file when the program closes it.
  using watching = openDatabase(file);

  const first = await llmEval(folder, ["run", "v1.yaml", "--label", `first | ${KEY}`]);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(api.asked.length, CASES * 3);
  assert.match(first.stdout, /^Run 1: mock suite\n/);
  assert.match(first.stdout, /cases: pass, flaky, fail +22, 1, 1\n/);
  assert.match(first.stdout, /pass@3 +95\.8 %\npass\^3 +91\.7 %\n/);
  assert.match(first.stdout, /label +first \| \[REDACTED\]\n/);
  assert.match(first.stdout, /judgeConsistency +100\.0 %\n/);
  assert.match(first.stderr, /\n7 of 72 attempts|\n8 of 72 attempts/);
  assert.match(first.stderr, /\n72 of 72 attempts\n/);
  assert.ok(!first.stdout.includes("of 72 attempts"), "progress is no result");

  const again = await llmEval(folder, ["estimate", "v2.yaml"]);
  assert.match(again.stdout, /last completed run, USD +\d\.\d+ spent by run 1\n/);

  const second = await llmEval(folder, ["run", "v2.yaml", "--baseline", "latest"]);
  assert.equal(second.code, 0, "without --fail-on-regression, a regression is only shown");
  assert.match(second.stdout, /^Run 2: mock suite\n/);
  assert.match(second.stdout, /\nbaseline +run 1\n/);
  assert.match(second.stdout, /\nRun 2 against run 1\n/);
  assert.match(second.stdout, /\nGate: regression\n-+\n\* regression: case-00\n\* regression: case-01\n/);
  assert.match(second.stdout, /\ncase-20 +improvement +fail +pass /);
  assert.match(
    second.stdout,
    /contains; the answer: no\\u001b\[31m red \\r\\u0007\| a \| b \|\\n\| c \| \[REDACTED\]\n/,
  );
  assert.match(second.stdout, /\ncase-22 +fail +0 of 3 +http_status: .*refused for \[REDACTED\]/);

  // Everything comes from the response cache now, except for the errors, which are not kept.
  const count = api.asked.length;
  const gated = await llmEval(folder, ["run", "v2.yaml", "--baseline", "1", "--fail-on-regression"]);
  assert.equal(gated.code, 1);
  assert.equal(api.asked.length, count + 3);

  const codes = async (...args: string[]) => (await llmEval(folder, ["compare", ...args])).code;
  assert.deepEqual(
    await Promise.all([
      codes("1", "2"),
      codes("1", "2", "--fail-on-regression"),
      codes("1", "1", "--fail-on-regression"),
    ]),
    [0, 1, 0],
  );

  const [terminal, markdown, json] = await Promise.all(
    ["terminal", "markdown", "json"].map((format) =>
      llmEval(folder, ["export", "2", "--against", "1", "--format", format]),
    ),
  );
  assert.deepEqual([terminal?.code, markdown?.code, json?.code], [0, 0, 0]);
  assert.deepEqual([terminal?.stderr, markdown?.stderr, json?.stderr], ["", "", ""]);
  assert.equal(terminal?.stdout, second.stdout, "the same report as after the run");

  const rows = markdownRows(markdown?.stdout ?? "");
  assert.deepEqual(rows.get("pass^3"), ["91.7 %", "83.3 %"]);
  assert.equal(rows.get("case-00")?.[0], "regression");
  assert.match(markdown?.stdout ?? "", /the answer: no\\\\u001b\\\[31m red <br>\\\\u0007\\\| a \\\| b \\\|<br>\\\| c/);
  for (const name of ["totalCostUsd", "totalSpentUsd", "costPerPass", "promptCacheHitRate", "responseCacheHitRate"]) {
    assert.equal(rows.get(name)?.length, 2, name);
  }
  assert.equal(rows.get("pass rate")?.length, 9, "the paired difference with its p-values");

  const exported = JSON.parse(json?.stdout ?? "") as Exported;
  assert.equal(exported.run.cases.length, CASES);
  assert.deepEqual(exported.summary.verdicts, { pass: 20, fail: 3, flaky: 1 });
  assert.deepEqual([exported.compared.a.run.id, exported.compared.comparison.gate.exitCode], [1, 1]);
  // 69 answers, and 2 calls of the judge for each: 40 * 44 + 60 * 1320 + 10 * 3960 nUSD. A request that was refused with 400 is free.
  const cost = (69 * COST_NUSD + 69 * 2 * 120_560) / 1e9;
  assert.deepEqual([exported.summary.totalCostUsd, exported.summary.callsWithoutCost], [cost, 0]);
  assert.equal(exported.summary.costPerPass, cost / 20);

  // The database and its -wal, with the marks that prove that the texts are there.
  assert.ok(watching.isOpen && existsSync(`${file}-wal`), "the -wal is there");
  const bytes = [readFileSync(file), readFileSync(`${file}-wal`)];
  assert.ok(bytes.some((one) => one.includes("refused for [REDACTED]")));
  assert.ok(bytes.some((one) => one.includes("first | [REDACTED]")));
  for (const one of bytes) assert.ok(!one.includes(KEY));
});

test("compare and run give 3 if there is nothing that may be compared", async (t) => {
  const api = await chatApi(t, () => "yes");
  const folder = suiteFolder(t, api.baseUrl, { k: 1 });
  assert.equal((await llmEval(folder, ["run", "v1.yaml"])).code, 0);
  const suite = JSON.parse(readFileSync(join(folder, "v1.yaml"), "utf8")) as object;
  const graders = [{ type: "contains" }, { type: "max-tokens", max: 1000 }];
  writeFileSync(join(folder, "other.yaml"), JSON.stringify({ ...suite, graders }));
  const other = await llmEval(folder, ["run", "other.yaml", "--baseline", "latest"]);
  assert.equal(other.code, 3);
  assert.match(other.stderr, /Warning: the baseline run 1 has other graders, so the comparison will give no verdict/);
  assert.match(other.stdout, /Gate: no verdict\n-+\n\* the graders of the two runs differ/);
  const compared = await llmEval(folder, ["compare", "1", "2", "--format", "json"]);
  assert.equal(compared.code, 3);
  const { a, comparison } = JSON.parse(compared.stdout) as Compared;
  assert.deepEqual([comparison.gate.exitCode, comparison.scores], [3, []]);
  assert.equal(a.summary.totalCostUsd, (CASES * COST_NUSD) / 1e9);

  // Another question in every case: nothing can be paired, and that is said before the run.
  const one = { id: `case-${KEY}`, input: { question: "question 0, another one" }, expected: { contains: ["yes"] } };
  const cases = [one];
  writeFileSync(join(folder, "changed.yaml"), JSON.stringify({ ...suite, dataset: undefined, cases, k: 2 }));
  const changed = await llmEval(folder, ["run", "changed.yaml", "--baseline", "1"]);
  assert.equal(changed.code, 3);
  assert.match(changed.stderr, /Warning: the baseline run 1 has none of these cases, so.*\n[\s\S]* attempts\n/);
  // The stored id is redacted, and the case is found all the same.
  const same = await llmEval(folder, ["run", "changed.yaml", "--baseline", "3"]);
  assert.equal(same.code, 0);
  assert.doesNotMatch(same.stderr, /Warning/);
  const different = JSON.parse((await llmEval(folder, ["compare", "1", "3", "--format", "json"])).stdout) as Compared;
  assert.deepEqual([different.a.summary.k, different.b.summary.k, different.b.run.k], [1, 1, 2]);
});

test("a program as the target: ranked files, their metrics, and no invented price", async (t) => {
  const folder = tempFolder(t);
  writeFileSync(
    join(folder, "search.mjs"),
    `console.log(JSON.stringify({ hits: [{ path: "x" }, { path: process.argv[2] }] }))`,
  );
  const cases = ["a.ts", "b.ts"].map((path) => ({ id: path, input: { path }, expected: { relevantFiles: [path] } }));
  const files = { list: "hits", path: "path" };
  const targets = [{ id: "search", type: "cli", program: "node", args: ["search.mjs", "{{path}}"], files }];
  const graders = [{ type: "recall", k: 5, min: 1 }, { type: "mrr" }];
  writeFileSync(join(folder, "suite.yaml"), JSON.stringify({ name: "search", cases, targets, graders }));
  const ran = await llmEval(folder, ["run", "suite.yaml", "--db", "own.db"]);
  assert.equal(ran.code, 0, ran.stderr);
  assert.doesNotMatch(ran.stderr, /Warning/, "a first run has nothing to warn about");
  const { stdout: json } = await llmEval(folder, ["export", "1", "--db", "own.db", "--format", "json"]);
  const { summary } = JSON.parse(json) as Exported;
  assert.deepEqual([summary.totalCostUsd, summary.totalSpentUsd, summary.callsWithoutCost], [null, null, 2]);
  assert.ok(existsSync(join(folder, "own.db")) && !existsSync(join(folder, ".llm-eval")));
  const { code, stdout } = await llmEval(folder, ["export", "1", "--db", "own.db", "--format", "markdown"]);
  assert.equal(code, 0);
  const rows = markdownRows(stdout);
  assert.deepEqual([rows.get("recall@5"), rows.get("mrr")], [["1.0000"], ["0.5000"]]);
  assert.deepEqual(rows.get("totalCostUsd"), ["n/a (calls without a known cost: 2)"]);
  assert.deepEqual(rows.get("target"), ["search (cli, node)"]);
});

test("a stored run can be read by id only if it is there", async (t) => {
  const api = await chatApi(t, () => "yes");
  const folder = suiteFolder(t, api.baseUrl, { k: 1 });
  await llmEval(folder, ["run", "v1.yaml"]);
  assert.equal(storedRun(folder, 1).status, "completed");
  const missing = await llmEval(folder, ["export", "7"]);
  assert.deepEqual([missing.code, missing.stdout, missing.stderr], [2, "", "Error: There is no run 7\n"]);
});
