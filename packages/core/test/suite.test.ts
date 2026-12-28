import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { stringify } from "yaml";

import { apiKeyNames, caseHash, loadDataset, loadSuite, relevanceOf } from "../src/index.ts";
import { apiTarget, cliTarget, folderWith } from "./helpers.ts";

/** The case from docs/ARCHITECTURE.md. */
const goldenCase = {
  id: "auth-login-search",
  tags: ["search", "auth"],
  input: { command: "search", query: "where is the login handled" },
  expected: {
    mustIncludeFiles: ["src/auth/login.ts"],
    mustExcludeFiles: ["test/auth.test.ts"],
    relevantFiles: ["src/auth/login.ts", "src/auth/session.ts"],
    gradedRelevance: { "src/auth/login.ts": 3, "src/auth/session.ts": 1 },
  },
};

const judge = {
  baseUrl: "https://api.deepseek.com",
  apiKeyEnv: "JUDGE_API_KEY",
  model: "deepseek-flash",
  maxTokens: 300,
};
const mcpHttp = {
  id: "m",
  type: "mcp",
  transport: "http",
  url: "https://example.com",
  tool: "x",
  files: { list: "", path: "path" },
};
const rubric = { type: "llm-judge", mode: "rubric", criteria: ["Is it polite?"], judge };

/** For suites with an openai-compat target, which has no files. */
const textSuite = {
  cases: [{ id: "a", input: { question: "?" }, expected: { text: "x" } }],
  graders: [{ type: "exact" }],
};

function load(t: TestContext, changes: Record<string, unknown>, files: Record<string, unknown> = {}) {
  const suite = {
    name: "s",
    cases: [goldenCase],
    targets: [cliTarget],
    graders: [{ type: "must-include-files" }],
    ...changes,
  };
  return loadSuite(join(folderWith(t, { "suite.yaml": stringify(suite), ...files }), "suite.yaml"));
}

/** Loads a suite that must be refused, and returns the message. */
function refusal(t: TestContext, changes: Record<string, unknown>, files: Record<string, unknown> = {}): string {
  let message = "";
  assert.throws(
    () => load(t, changes, files),
    (error: Error) => {
      message = error.message;
      return error.name === "ConfigError";
    },
  );
  return message;
}

test("the suite and the case of ARCHITECTURE.md are accepted", (t) => {
  const yaml = `
name: repo-intel-retrieval
dataset: ./golden-queries.json
k: 1
targets:
  - id: repo-intel
    type: cli
    program: node
    cwd: .
    commands:
      search:
        args: [packages/cli/src/index.ts, search, --json, --limit, "10", --, "{{query}}"]
        files: { list: hits, path: path }
      impact:
        args: [packages/cli/src/index.ts, impact, --json, --depth, "{{depth}}", --, "{{target}}"]
        files: { list: "", path: path }
    passEnv: [LANG]
    targetRevision: abc1234
    timeoutMs: 30000
    maxOutputBytes: 1048576
graders:
  - { type: must-include-files }
  - { type: recall, k: 5, min: 0.8 }
  - { type: ndcg, k: 10 }
`;
  const folder = folderWith(t, { "suite.yaml": yaml, "golden-queries.json": [goldenCase] });
  const loaded = loadSuite(join(folder, "suite.yaml"));
  assert.deepEqual(loaded.cases, [goldenCase]);
  assert.equal(loaded.dir, folder.replaceAll("\\", "/"));
  const [target] = loaded.suite.targets;
  assert.ok(target?.type === "cli");
  assert.equal(target.targetRevision, "abc1234");
  assert.deepEqual(target.passEnv, ["LANG"]);
});

test("an unknown key, a second id and an inline apiKey are refused, and the key is not printed", (t) => {
  assert.match(
    refusal(t, { cases: [{ ...goldenCase, exepcted: {} }] }),
    / {2}cases\[0\]: Unrecognized key: "exepcted"/,
  );
  assert.match(refusal(t, { cases: [goldenCase, goldenCase] }), /Second case with the id auth-login-search/);
  assert.match(refusal(t, { targets: [cliTarget, cliTarget] }), /Second target with the id tool/);
  const inline = refusal(t, { targets: [{ ...apiTarget, apiKey: "sk-test-secret-123456" }] });
  assert.match(inline, /targets\[0\]: Unrecognized key: "apiKey"/);
  assert.doesNotMatch(inline, /sk-test/);
  const swapped = refusal(t, { targets: [{ ...apiTarget, apiKeyEnv: "sk-test-secret-123456" }] });
  assert.match(swapped, /Expected the name of a variable, not its value/);
  assert.doesNotMatch(swapped, /sk-test/);
});

test("a syntax error names the line and does not quote the file", (t) => {
  const folder = folderWith(t, {
    "suite.yaml": 'name: s\nkey: "sk-test-secret-123456\n',
    "bad.jsonl": '{"id":"a","input":{}}\n{',
  });
  assert.throws(
    () => loadSuite(join(folder, "suite.yaml")),
    (error: Error) => /line \d/.test(error.message) && !error.message.includes("sk-test"),
  );
  assert.throws(() => loadDataset(join(folder, "bad.jsonl")), /bad\.jsonl, line 2: not valid JSON/);
  assert.throws(() => loadDataset(join(folder, "none.json")), /Cannot read .*none\.json: ENOENT/);
  assert.throws(() => loadDataset(join(folder, "cases.csv")), /a \.json or a \.jsonl file/);
});

test("no message about a file quotes it", (t) => {
  const secret = "hunter2hunter2";
  const datasets = [secret, `{"a": ${secret}}`, `{"a": "${secret}" "b"}`, `[{"id": "${secret}`, `{"a": 1}${secret}`];
  for (const text of datasets) {
    for (const name of ["d.json", "d.jsonl"]) {
      const message = refusal(t, { cases: undefined, dataset: name }, { [name]: text });
      assert.match(message, /not valid JSON/);
      assert.doesNotMatch(message, /hunter/);
    }
  }
  const suites = [
    `apiKey: *${secret}`,
    `apiKey: !${secret} ${secret}`,
    `name: !${secret} s`,
    `a: "${secret}`,
    `${secret}: [`,
  ];
  for (const text of suites) {
    const file = join(folderWith(t, { "suite.yaml": text }), "suite.yaml");
    assert.throws(
      () => loadSuite(file),
      (error: Error) => error.name === "ConfigError" && !error.message.includes("hunter"),
      text,
    );
  }
});

test("a tag that YAML does not know is refused, although the rest of the suite is right", (t) => {
  const suite = { name: "s", targets: [apiTarget], ...textSuite };
  const text = stringify(suite);
  loadSuite(join(folderWith(t, { "suite.yaml": text }), "suite.yaml"));
  const file = join(folderWith(t, { "suite.yaml": text.replace("name: s", "name: !x s") }), "suite.yaml");
  assert.throws(() => loadSuite(file), /line 1: not valid YAML \(tag resolve failed\)/);
});

test("an empty suite file is called empty", (t) => {
  for (const text of ["", "# only a comment\n"]) {
    const file = join(folderWith(t, { "suite.yaml": text }), "suite.yaml");
    assert.throws(() => loadSuite(file), { name: "ConfigError", message: /suite\.yaml: the file is empty$/ });
  }
});

test("values that JSON does not have are refused", (t) => {
  for (const value of ["{ limit: .nan }", "{ limit: .inf }", "&a { x: *a }"]) {
    const text = `name: s\ntargets: [{ id: m, type: mcp, transport: stdio, program: p, tool: t, arguments: ${value} }]\n`;
    const file = join(folderWith(t, { "suite.yaml": text }), "suite.yaml");
    assert.throws(() => loadSuite(file), { name: "ConfigError", message: /a value that JSON does not have/ });
  }
});

test("a dataset can be .jsonl, with a byte order mark, CRLF and blank lines", (t) => {
  const lines = `\uFEFF{"id":"a","input":{"n":1}}\r\n\r\n{"id":"b","input":{"yes":true}}\r\n`;
  const cases = loadDataset(join(folderWith(t, { "cases.jsonl": lines }), "cases.jsonl"));
  assert.deepEqual(
    cases.map((one) => one.id),
    ["a", "b"],
  );
  assert.throws(() => loadDataset(join(folderWith(t, { "empty.jsonl": "" }), "empty.jsonl")), /Too small/);
});

test("a suite has either a dataset or cases, and a grader that can fail", (t) => {
  assert.match(refusal(t, { dataset: "x.json" }), /either dataset or cases/);
  assert.match(refusal(t, { cases: undefined }), /either dataset or cases/);
  const pairwise = { type: "llm-judge", mode: "pairwise", against: "baseline", judge };
  for (const grader of [{ type: "recall", k: 5 }, { type: "mrr" }, pairwise]) {
    assert.match(refusal(t, { graders: [grader] }), /at least one grader that can fail/);
  }
  assert.match(refusal(t, { graders: [{ type: "recall", k: 5, min: 0 }] }), /graders\[0\]\.min/);
});

test("a case without the expectation of a grader is refused", (t) => {
  const bare = { id: "bare", input: { query: "x" } };
  const needs = (grader: object) => refusal(t, { cases: [bare], graders: [grader] });
  assert.match(needs({ type: "exact" }), /case bare: the grader exact needs expected\.text/);
  assert.match(needs({ type: "must-exclude-files" }), /needs expected\.mustExcludeFiles/);
  assert.match(needs({ type: "json-schema" }), /needs expected\.jsonSchema/);
  assert.match(needs({ type: "contains" }), /needs expected\.contains/);
  assert.match(needs({ type: "regex" }), /needs expected\.regex/);
  assert.match(needs({ type: "must-include-files" }), /needs expected\.mustIncludeFiles/);
  assert.match(needs({ type: "recall", k: 5, min: 1 }), /needs a file in expected\.relevantFiles/);
  assert.match(
    needs({ type: "llm-judge", mode: "pairwise", against: "reference", judge }),
    /needs expected\.reference/,
  );
  const zero = { ...bare, expected: { gradedRelevance: { "a.ts": 0 } } };
  assert.match(refusal(t, { cases: [zero], graders: [{ type: "mrr", min: 1 }] }), /needs a file/);
  // An empty list says that there is nothing to check, a schema in the grader is enough.
  load(t, { cases: [{ ...bare, expected: { mustIncludeFiles: [] } }] });
  load(t, { cases: [bare], graders: [{ type: "json-schema", schema: { type: "object" } }] });
});

test("a grader for files needs a target that has files, and input.command names a command", (t) => {
  const { files, ...withoutFiles } = cliTarget;
  for (const grader of [{ type: "must-include-files" }, { type: "must-exclude-files" }, { type: "mrr", min: 1 }]) {
    const graders = [grader];
    assert.match(
      refusal(t, { graders, targets: [apiTarget] }),
      /target flash: the grader .* needs a cli or mcp target/,
    );
    assert.match(
      refusal(t, { graders, targets: [cliTarget, { ...withoutFiles, id: "b" }] }),
      /target b: .* needs files/,
    );
  }
  const { args, ...shared } = withoutFiles;
  const commands = { search: { args, files }, impact: { args } };
  assert.match(refusal(t, { targets: [{ ...shared, files, commands }] }), /files belongs to each command/);
  assert.match(refusal(t, { targets: [{ ...shared, args, commands }] }), /either args or commands/);
  assert.match(refusal(t, { targets: [{ ...shared, commands }] }), /needs files, for each command/);
  load(t, { targets: [{ ...shared, commands: { search: commands.search } }] });
  const other = { ...shared, commands: { find: commands.search } };
  assert.match(refusal(t, { targets: [other] }), /case auth-login-search: input\.command is not one of the commands/);
});

test("input.command must be a text: true and a missing one do not name the commands true and undefined", (t) => {
  const { args, files, ...shared } = cliTarget;
  const targets = [{ ...shared, commands: { true: { args, files }, undefined: { args, files } } }];
  const withInput = (input: object) => ({ targets, cases: [{ ...goldenCase, input }] });
  load(t, withInput({ command: "true", query: "x" }));
  load(t, withInput({ command: "undefined", query: "x" }));
  for (const input of [{ command: true, query: "x" }, { query: "x" }]) {
    assert.match(refusal(t, withInput(input)), /input\.command is not one of the commands/);
  }
});

test("a missing name stops the suite before the first call, and a value like an option only gives a warning", (t) => {
  const { args, ...shared } = cliTarget;
  const risky = { ...shared, id: "risky", args: ["cli.ts", "{{query}}"] };
  const cases = [{ ...goldenCase, input: { query: "--db=x" } }];
  assert.match(
    refusal(t, { targets: [cliTarget, risky], cases: [{ ...goldenCase, input: {} }] }),
    /case auth-login-search: input\.query is missing \(target tool\)\n.*\(target risky\)/,
  );
  const { warnings } = load(t, { targets: [{ ...shared, args }, risky], cases });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /^target risky: .* can take it for an option \(case auth-login-search\)$/);
});

test("paths are normalized, and both relevance fields must name the same files", (t) => {
  const expected = {
    mustIncludeFiles: [".\\src\\a.ts"],
    relevantFiles: ["./a.ts"],
    gradedRelevance: { "a.ts": 2, "b.ts": 0 },
  };
  const [one] = load(t, { cases: [{ id: "a", input: { query: "x" }, expected }] }).cases;
  assert.deepEqual(one?.expected.mustIncludeFiles, ["src/a.ts"]);
  assert.deepEqual([...relevanceOf(one.expected)], [["a.ts", 2]]);
  assert.deepEqual([...relevanceOf({ relevantFiles: ["x.ts"] })], [["x.ts", 1]]);

  const refused = (wrong: object) => refusal(t, { cases: [{ id: "a", input: { query: "x" }, expected: wrong }] });
  assert.match(refused({ relevantFiles: ["a.ts"], gradedRelevance: { "b.ts": 1 } }), /must be the same/);
  assert.match(refused({ mustIncludeFiles: ["a.ts", "./a.ts"] }), /listed twice/);
  assert.match(refused({ mustExcludeFiles: ["./"] }), /mustExcludeFiles\[0\]/);
  assert.match(refused({ gradedRelevance: { "./": 1 } }), /Expected the path of a file/);
  assert.match(refused({ gradedRelevance: { "a.ts": 1, "./a.ts": 2 } }), /listed twice/);
});

test("a pattern or a schema that cannot be used is refused before the run", (t) => {
  assert.match(
    refusal(t, { cases: [{ id: "a", input: {}, expected: { regex: "(" } }] }),
    /Not a valid regular expression/,
  );
  const schema = { type: "object", required: ["a"] };
  assert.match(
    refusal(t, { graders: [{ type: "json-schema", schema }] }),
    /graders\[0\]\.schema: The required property a/,
  );
});

const pass = (variable: string) => ({
  targets: [
    { ...cliTarget, passEnv: [variable] },
    { ...mcpHttp, apiKeyEnv: "MY_PROVIDER" },
  ],
});

test("passEnv refuses secret-like names and the variables with the keys", (t) => {
  assert.match(refusal(t, pass("NPM_TOKEN")), /secret-like name/);
  assert.match(refusal(t, pass("My_Provider")), /My_Provider holds an API key/);
  const lower = { targets: [cliTarget, { ...mcpHttp, apiKeyEnv: "my_provider" }] };
  assert.match(
    refusal(t, { targets: [{ ...cliTarget, passEnv: ["MY_PROVIDER"] }, lower.targets[1]] }),
    /holds an API key/,
  );
  load(t, pass("LANG"));
  const graders = [{ ...rubric, judge: { ...judge, apiKeyEnv: "JUDGE_PROVIDER" } }];
  const targets = [{ ...cliTarget, passEnv: ["judge_provider"] }];
  assert.match(refusal(t, { targets, graders }), /judge_provider holds an API key/);
});

const withTokens = (maxTokens: number) => ({ ...textSuite, targets: [{ ...apiTarget, maxTokens }] });

test("maxTokens has an upper limit, for a target and for the judge", (t) => {
  load(t, withTokens(1_000_000));
  assert.match(refusal(t, withTokens(1_000_001)), /targets\[0\]\.maxTokens: Too big/);
  const graders = [{ ...rubric, judge: { ...judge, maxTokens: 1_000_001 } }];
  assert.match(refusal(t, { graders }), /graders\[0\]\.judge\.maxTokens: Too big/);
});

const withUrl = (baseUrl: string) => ({ ...textSuite, targets: [{ ...apiTarget, baseUrl }] });

test("a key goes only to https or to this machine", (t) => {
  for (const url of ["http://example.com", "http://127.0.0.1.example.com", "ftp://localhost", "nonsense"]) {
    assert.match(refusal(t, withUrl(url)), /baseUrl/, url);
  }
  for (const url of [
    "https://user:pa55word@example.com",
    "https://example.com/v1?api_key=pa55word",
    "https://x.test/#pa55word",
  ]) {
    const message = refusal(t, withUrl(url));
    assert.match(message, /must not contain a user, a password, a query or a fragment$/);
    assert.doesNotMatch(message, /pa55word/);
  }
  for (const url of ["https://example.com/v1", "http://localhost:1234/v1", "http://127.0.0.1:1", "http://[::1]:1"]) {
    load(t, withUrl(url));
  }
});

test("thinking of the judge is disabled by default, and null leaves it out", (t) => {
  const thinkingOf = (changes: object) => {
    const [grader] = load(t, { graders: [{ ...rubric, judge: { ...judge, ...changes } }] }).suite.graders;
    assert.ok(grader?.type === "llm-judge");
    return grader.judge.thinking;
  };
  assert.equal(thinkingOf({}), "disabled");
  assert.equal(thinkingOf({ thinking: "enabled" }), "enabled");
  assert.equal(thinkingOf({ thinking: null }), null);
  assert.match(refusal(t, { targets: [{ ...apiTarget, thinking: null }] }), /targets\[0\]\.thinking/);
});

test("max-cost-usd without a price and max-tokens without token counts are refused", (t) => {
  const cases = [{ ...goldenCase, input: { query: "x", question: "x" } }];
  const cost = { cases, graders: [{ type: "max-cost-usd", max: 0.01 }] };
  assert.match(
    refusal(t, { ...cost, targets: [{ ...apiTarget, model: "unknown" }] }),
    /needs a price for the model unknown/,
  );
  assert.match(refusal(t, { ...cost, targets: [{ ...apiTarget, model: "constructor" }] }), /needs a price/);
  assert.match(refusal(t, cost), /target tool: the grader max-cost-usd needs an openai-compat target/);
  assert.match(refusal(t, { graders: [{ type: "max-tokens", max: 10 }] }), /needs an openai-compat target/);
  const second = [apiTarget, { ...apiTarget, id: "b", model: "unknown" }];
  assert.match(refusal(t, { ...cost, targets: second }), /target b: .* needs a price/);
  load(t, { ...cost, targets: [apiTarget] });
});

test("pricing and holidays can come from files next to the suite", (t) => {
  const rates = { cacheHit: 0.0375, cacheMiss: 0.0375, output: 1 };
  const pricing = { usdPerMillionTokens: { mine: { peak: rates, offPeak: rates } }, peakWindowsUtc: [] };
  const changes = { pricing: "p.json", holidays: "h.json" };
  const loaded = load(t, changes, { "p.json": pricing, "h.json": { years: { "2030": [] } } });
  assert.deepEqual(loaded.pricing, { ...pricing, holidays: { "2030": [] } });
  assert.match(refusal(t, changes, { "p.json": pricing, "h.json": {} }), /h\.json:\n {2}years/);
});

test("the names of all keys are collected", (t) => {
  const mcp = { ...mcpHttp, apiKeyEnv: "MCP_KEY" };
  const { suite } = load(t, {
    targets: [apiTarget, mcp, cliTarget],
    graders: [rubric, { type: "contains" }],
    cases: [{ id: "a", input: { question: "x", query: "x" }, expected: { contains: ["x"] } }],
  });
  assert.deepEqual(apiKeyNames(suite), ["DEEPSEEK_API_KEY", "MCP_KEY", "JUDGE_API_KEY"]);
});

test("hashes: the case without its id and tags, the graders with their limits, the suite with its cases", (t) => {
  const one = load(t, {});
  assert.equal(load(t, {}).suiteHash, one.suiteHash);
  const [first] = one.cases;
  assert.ok(first);
  assert.equal(caseHash({ ...first, id: "other", tags: [] }), caseHash(first));
  assert.notEqual(caseHash({ ...first, input: {} }), caseHash(first));
  const stricter = load(t, { graders: [{ type: "must-include-files", k: 3 }] });
  assert.notEqual(stricter.gradersHash, one.gradersHash);
  assert.notEqual(stricter.suiteHash, one.suiteHash);
  const program = load(t, { targets: [{ ...cliTarget, program: "deno" }] });
  assert.equal(program.gradersHash, one.gradersHash);
  assert.notEqual(program.suiteHash, one.suiteHash);
  const withDataset = (query: string) =>
    load(t, { cases: undefined, dataset: "d.json" }, { "d.json": [{ ...goldenCase, input: { query } }] }).suiteHash;
  assert.notEqual(withDataset("a"), withDataset("b"));
  assert.notEqual(load(t, { cases: [{ ...goldenCase, input: { query: "x" } }] }).suiteHash, one.suiteHash);
});
