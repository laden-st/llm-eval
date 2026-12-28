import assert from "node:assert/strict";
import { test } from "node:test";

import { caseSchema, checkTemplates, fillTarget, targetSchema } from "../src/index.ts";
import type { Case } from "../src/index.ts";
import { apiTarget, cliTarget } from "./helpers.ts";

const cli = (args: string[]) => targetSchema.parse({ ...cliTarget, args });
const oneCase = (input: object, id = "a"): Case => caseSchema.parse({ id, input });

test("a value fills one argument and is never split, read again or taken for a pattern", () => {
  const target = cli(["x.ts", "--", "{{query}}", "--limit={{ n }}"]);
  for (const query of ["; echo PWNED", 'a "b" c', "$& $1", "{{n}}", "", "a\nb"]) {
    assert.deepEqual(fillTarget(target, { query, n: 5 }), ["x.ts", "--", query, "--limit=5"]);
  }
});

test("messages are filled with texts, and arguments of a tool keep the type of the value", () => {
  assert.deepEqual(fillTarget(targetSchema.parse(apiTarget), { question: true }), [{ role: "user", content: "true" }]);
  const mcp = targetSchema.parse({
    id: "m",
    type: "mcp",
    transport: "http",
    url: "https://example.com",
    tool: "search",
    arguments: { limit: "{{n}}", list: ["{{yes}}", 1, null], nested: { text: "top {{n}}" } },
  });
  assert.deepEqual(fillTarget(mcp, { n: 5, yes: false }), {
    limit: 5,
    list: [false, 1, null],
    nested: { text: "top 5" },
  });
});

test("a missing name is found for every case before the first call, also one that every object inherits", () => {
  const target = cli(["{{query}}", "{{constructor}}"]);
  const cases = [
    oneCase({ query: "x" }),
    oneCase({ constructor: "y" }, "b"),
    oneCase({ query: "x", constructor: "y" }),
  ];
  assert.deepEqual(checkTemplates(target, cases).problems, [
    "case a: input.constructor is missing (target tool)",
    "case b: input.query is missing (target tool)",
  ]);
  assert.throws(() => fillTarget(target, {}), { name: "ConfigError" });
});

test("a placeholder where nothing is filled in is a problem, and not sent as it is", () => {
  const shared = { id: "m", type: "mcp", tool: "x" };
  const stdio = targetSchema.parse({ ...shared, transport: "stdio", program: "node", args: ["s.js", "--db={{db}}"] });
  assert.match(checkTemplates(stdio, []).problems.join(), /^target m: \{\{db\}\} is not filled there/);
  const named = { ...shared, transport: "http", url: "https://example.com", arguments: { list: [{ "{{k}}": 1 }] } };
  assert.match(checkTemplates(targetSchema.parse(named), [oneCase({ k: "x" })]).problems.join(), /\{\{k\}\} is not/);
});

test("a value that looks like an option gives a warning, unless there is a -- before it", () => {
  const cases = [oneCase({ q: "--db=x" }), oneCase({ q: "plain" }, "b"), oneCase({ q: "-v" }, "c")];
  const warnings = (args: string[]) => checkTemplates(cli(args), cases).warnings;
  const [warning, ...rest] = warnings(["search", "{{q}}", "--", "{{q}}"]);
  assert.match(warning ?? "", /target tool: a value for \{\{q\}\} starts with "-".*\(cases a, c\)/);
  assert.doesNotMatch(warning ?? "", /--db/, "the value is not quoted");
  assert.deepEqual(rest, []);
  assert.deepEqual(warnings(["search", "--", "{{q}}"]), []);
  assert.deepEqual(warnings(["--query={{q}}"]), [], "this cannot become another option");
});
