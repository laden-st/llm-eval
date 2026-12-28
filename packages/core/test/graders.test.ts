import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import {
  caseSchema,
  costOf,
  gradeCitations,
  gradeDeterministic,
  gradeRetrieval,
  graderSchema,
  loadManifest,
  loadPricing,
  priceOf,
} from "../src/index.ts";
import type { DeterministicGrader, Expected, Graded, Grader, RetrievalGrader, TargetOutput } from "../src/index.ts";
import { folderWith } from "./helpers.ts";

const expectation = (expected: object): Expected => caseSchema.parse({ id: "a", input: {}, expected }).expected;
const output = (fields: Partial<TargetOutput> = {}): TargetOutput => ({ text: "", latencyMs: 1, ...fields });

function grade(grader: object, expected: object, answer: Partial<Graded> = {}) {
  const parsed = graderSchema.parse(grader) as DeterministicGrader;
  return gradeDeterministic(
    parsed,
    { output: output(), files: null, costNusd: null, ...answer },
    expectation(expected),
  );
}
const gradeText = (type: string, expected: object, text: string) =>
  grade({ type }, expected, { output: output({ text }) });

test("exact, contains and regex", () => {
  assert.equal(gradeText("exact", { text: "yes" }, "yes").passed, true);
  assert.equal(gradeText("exact", { text: "yes" }, "yes\n").passed, false, "a line break counts");
  assert.equal(gradeText("exact", { text: "" }, "").passed, true);
  assert.deepEqual(gradeText("contains", { contains: ["a", "B", "c"] }, "a b c"), {
    type: "contains",
    passed: false,
    score: null,
    details: { missing: ["B"] },
  });
  assert.equal(gradeText("contains", { contains: ["a", "c"] }, "a b c").passed, true);
  assert.equal(gradeText("regex", { regex: String.raw`\d{3}` }, "code 123").passed, true);
  assert.equal(gradeText("regex", { regex: String.raw`^\d{3}$` }, "code 123").passed, false);
});

const endless = `${"a".repeat(50)}!`;

test("a pattern that never ends is an error in less than 1 s, as a regex and in a schema", () => {
  const schema = { type: "object", properties: { a: { type: "string", pattern: "^(a+)+$" } } };
  for (const run of [
    () => gradeText("regex", { regex: "^(a+)+$" }, endless),
    () => grade({ type: "json-schema", schema }, {}, { output: output({ json: { a: endless } }) }),
  ]) {
    const startedAt = performance.now();
    const { passed, details } = run();
    assert.ok(performance.now() - startedAt < 1000);
    assert.equal(passed, false);
    assert.match(String(details["error"]), /did not come to an end within 250 ms/);
  }
  assert.equal(gradeText("regex", { regex: "^(a+)+$" }, "aaa").passed, true, "the same pattern can still pass");
});

test("a pattern that uses up the stack is an error and does not end the run", () => {
  const regex = "^(?:(a)|(b)|(c)|(d)|(e)|(f)|(g)|(h))*$";
  const { passed, details } = gradeText("regex", { regex }, "abcdefgh".repeat(125_000));
  assert.equal(passed, false);
  assert.match(String(details["error"]), /too long for the pattern|did not come to an end/);
});

test("json-schema names the places of the errors, and takes the schema of the grader or of the case", () => {
  const schema = {
    type: "object",
    properties: { list: { type: "array", items: { type: "integer" } }, name: { type: "string" } },
    required: ["name"],
    additionalProperties: false,
  };
  const check = (json: unknown) => grade({ type: "json-schema" }, { jsonSchema: schema }, { output: output({ json }) });
  assert.equal(check({ name: "x", list: [1, 2] }).passed, true);
  const { passed, details } = check({ list: [1, "2"], more: 1 });
  assert.equal(passed, false);
  const errors = details["errors"] as { path: string; message: string }[];
  assert.deepEqual(errors.map(({ path }) => path).toSorted(), ["(root)", "list[1]", "name"]);
  const own = { type: "json-schema", schema: { type: "null" } };
  assert.equal(grade(own, { jsonSchema: schema }, { output: output({ json: null }) }).passed, true);
  assert.deepEqual(grade(own, {}).details, { error: "The answer is not JSON" });
});

test("the limits include their own value, and what is unknown does not pass", () => {
  const usage = { promptTokens: 10_000, promptCacheHitTokens: 8000, completionTokens: 500, reasoningTokens: 400 };
  const price = priceOf(loadPricing(), "deepseek-flash");
  assert.ok(price);
  const answer = { output: output({ usage, latencyMs: 20 }), costNusd: costOf(usage, price.peak) };
  const passes = (type: string, max: number) => grade({ type, max }, {}, answer).passed;
  assert.deepEqual([passes("max-latency-ms", 20), passes("max-latency-ms", 19.9)], [true, false]);
  // Cache hits and reasoning tokens are not counted twice.
  assert.deepEqual([passes("max-tokens", 10_500), passes("max-tokens", 10_499)], [true, false]);
  // The example of METHODOLOGY.md at the peak price.
  assert.deepEqual([passes("max-cost-usd", 0.001248), passes("max-cost-usd", 0.001247)], [true, false]);
  for (const type of ["max-tokens", "max-cost-usd"]) {
    const { passed, details } = grade({ type, max: 1_000_000 }, {});
    assert.equal(passed, false);
    assert.match(String(details["error"]), /did not report its tokens/);
  }
});

test("files that must or must not be there, in the whole answer or in the first k different ones", () => {
  const files = [".\\src\\a.ts", "src/a.ts", "b.ts", "c.ts"];
  const expected = { mustIncludeFiles: ["src/a.ts", "./b.ts", "d.ts"], mustExcludeFiles: ["b.ts", "x.ts"] };
  assert.deepEqual(grade({ type: "must-include-files" }, expected, { files }).details, { missing: ["d.ts"] });
  const both = { mustIncludeFiles: ["src/a.ts", "b.ts"] };
  // The first place of a.ts counts once, so b.ts is the second file.
  assert.equal(grade({ type: "must-include-files", k: 2 }, both, { files }).passed, true);
  assert.equal(grade({ type: "must-include-files", k: 1 }, both, { files }).passed, false);
  assert.deepEqual(grade({ type: "must-exclude-files" }, expected, { files }).details, { forbidden: ["b.ts"] });
  assert.equal(grade({ type: "must-exclude-files", k: 1 }, expected, { files }).passed, true);
  assert.equal(grade({ type: "must-include-files" }, { mustIncludeFiles: [] }, { files: [] }).passed, true);
  assert.throws(() => grade({ type: "must-exclude-files" }, expected, { files: null }), /without what it needs/);
});

const retrieval = (grader: object, files: string[], expected: object) =>
  gradeRetrieval(graderSchema.parse(grader) as RetrievalGrader, files, expectation(expected));

function near(actual: number | null, wanted: number): void {
  assert.ok(actual !== null && Math.abs(actual - wanted) < 1e-6, `${actual} is not ${wanted}`);
}

test("the worked example of METHODOLOGY.md", () => {
  const files = ["a", "b", "c", "d", "e"];
  const graded = { gradedRelevance: { b: 3, d: 1, f: 2, z: 0 } };
  const score = (type: string, expected: object = graded, k = 5) =>
    retrieval(type === "mrr" ? { type } : { type, k }, files, expected).score;
  near(score("recall"), 0.666667);
  near(score("precision"), 0.4);
  near(score("hit"), 1);
  near(score("mrr"), 0.5);
  near(score("ndcg"), 0.516054);
  near(score("ndcg", { relevantFiles: ["b", "d", "f"] }), 0.498189);
  // By hand: with K = 2 the best order is f = 2 after b = 3, and only b is found, at the second place.
  near(score("ndcg", graded, 2), 7 / Math.log2(3) / (7 + 3 / Math.log2(3)));
  near(score("recall", graded, 1), 0);
  near(score("hit", graded, 1), 0);
  near(score("precision", graded, 10), 0.2);
});

test("a file counts once, at its first place, whatever way its path is written", () => {
  const files = ["x.ts", ".\\src\\a.ts", "src/a.ts", "./src/a.ts", "b.ts"];
  const expected = { relevantFiles: ["src/a.ts", "b.ts"] };
  near(retrieval({ type: "precision", k: 3 }, files, expected).score, 2 / 3);
  near(retrieval({ type: "recall", k: 3 }, files, expected).score, 1);
  near(retrieval({ type: "ndcg", k: 3 }, files, expected).score, (1 / Math.log2(3) + 1 / 2) / (1 + 1 / Math.log2(3)));
  assert.deepEqual(retrieval({ type: "recall", k: 2 }, files, expected).details, { found: ["src/a.ts"], relevant: 2 });
});

test("a perfect order has NDCG 1, an answer without files has 0, and min decides", () => {
  const expected = { gradedRelevance: { a: 2, b: 1 } };
  near(retrieval({ type: "ndcg", k: 10 }, ["a", "b"], expected).score, 1);
  for (const type of ["recall", "precision", "hit", "ndcg"]) {
    assert.equal(retrieval({ type, k: 5 }, [], expected).score, 0);
  }
  assert.deepEqual(retrieval({ type: "mrr" }, ["x"], expected), {
    type: "mrr",
    passed: null,
    score: 0,
    details: { found: [], relevant: 2 },
  });
  assert.equal(retrieval({ type: "recall", k: 5, min: 0.5 }, ["a"], expected).passed, true);
  assert.equal(retrieval({ type: "recall", k: 5, min: 0.6 }, ["a"], expected).passed, false);
});

const citations = graderSchema.parse({ type: "citations", manifest: "m.json" }) as Extract<
  Grader,
  { type: "citations" }
>;
const manifest = new Map([
  ["src/a.ts", 20],
  ["empty.ts", 0],
  ["Makefile", 5],
]);
const cite = (text: string, minCitations = 1) => gradeCitations({ ...citations, minCitations }, text, manifest);

test("citations in all three forms, at the edges of a file", () => {
  const text = String.raw`See [src/a.ts:1-20], [src/a.ts:20], [./src/a.ts:L10-L20] and [.\src\a.ts:5-5] [Makefile:3](x), [src/a.ts: 3 – 4].`;
  assert.deepEqual(cite(text), {
    type: "citations",
    passed: true,
    score: null,
    details: { citations: 6, minCitations: 1, wrongCount: 0, wrong: [] },
  });
});

test("one wrong citation is enough to fail, and it says why", () => {
  const problems: Record<string, RegExp> = {
    "[src/b.ts:1]": /no such file/,
    "[src/nope.ts:10–20]": /no such file/,
    "[src/a.ts:10-20, 30]": /not written as/,
    "[src/a.ts:1, src/b.ts:1]": /not written as/,
    "[C:/src/a.ts:1]": /no such file/,
    "[src/a.ts:0]": /from 1/,
    "[src/a.ts:0-5]": /from 1/,
    "[src/a.ts:21]": /has 20 lines/,
    "[src/a.ts:19-21]": /has 20 lines/,
    "[src/a.ts:5-4]": /wrong way round/,
    "[empty.ts:1]": /has 0 lines/,
    "[src/../src/a.ts:1]": /contains \.\./,
    "[../src/a.ts:1]": /contains \.\./,
    [`[src/a.ts:${"9".repeat(400)}]`]: /has 20 lines/,
  };
  for (const [citation, problem] of Object.entries(problems)) {
    const { passed, details } = cite(`Right: [src/a.ts:1]. Wrong: ${citation}.`);
    assert.equal(passed, false, citation);
    const [wrong, ...rest] = details["wrong"] as { citation: string; problem: string }[];
    assert.equal(wrong?.citation, citation.slice(0, 200));
    assert.match(wrong.problem, problem);
    assert.equal(rest.length, 0);
  }
});

test("an answer needs enough citations, and what only looks like one does not count", () => {
  const others = `At [12:30], [28.12.2026 12:30:15] or [2026-12-28 10:30] in a[0], s[i:10], buf[self.pos:10], f(x)[a.b:1], [1, 2],
    [10.0.0.1:8080], [http://localhost:3000], [v1.2: 3 changes] and [Fig. 3: 12 units], see src/a.ts:10.`;
  assert.deepEqual(cite(others).details, { citations: 0, minCitations: 1, wrongCount: 0, wrong: [] });
  assert.equal(cite(others).passed, false);
  assert.equal(cite(`${others} [src/a.ts:10]`).passed, true);
  assert.equal(cite("no source", 0).passed, true);
  assert.equal(cite("[src/a.ts:1]", 2).passed, false);
  const startedAt = performance.now();
  const parts = ["a:1", ":1", "a:1-", ": ", " ", "1", "a:1]", "a.b:1 ", "[a]", "[a]:1"].map((part) =>
    part.repeat(50_000),
  );
  const ends = ["", "]", "\rx]", "\u2028x]"];
  const hostile = parts.flatMap((part) => ends.map((end) => `[${part}${end}\n`));
  for (const one of ["[a.b:1".repeat(50_000), "[".repeat(50_000), ...hostile]) cite(one);
  assert.ok(performance.now() - startedAt < 3000, "a hostile answer does not take long");
});

test("a path can have brackets, a citation can stand in two of them, and one after a word counts if the file exists", () => {
  const files = new Map([["app/[id]/page.tsx", 9]]);
  const check = (text: string) => gradeCitations(citations, text, files);
  assert.equal(check("[app/[id]/page.tsx:9]").passed, true);
  assert.equal(check("[app/[id]/page.tsx:10]").passed, false);
  assert.equal(check("[app/[id]/other.tsx:1]").details["wrongCount"], 1);
  assert.equal(cite("[[src/a.ts:1]]").passed, true);
  assert.equal(cite("handler[src/a.ts:1]").passed, true);
  assert.equal(cite("handler[src/a.ts:99]").passed, false);
});

test("the details of many wrong citations stay small", () => {
  const { details } = cite(`[a.b:1]`.repeat(1000) + `[${"a/".repeat(1000)}b:1]`);
  assert.equal(details["wrongCount"], 1001);
  assert.equal((details["wrong"] as unknown[]).length, 20);
  const [long] = cite(`[${"a/".repeat(1000)}b:1]`).details["wrong"] as { citation: string }[];
  assert.equal(long?.citation.length, 200);
});

test("a manifest is normalized, and a wrong one is refused", (t) => {
  const folder = folderWith(t, {
    "good.json": { ".\\src\\a.ts": 3 },
    "twice.json": { "a.ts": 1, "./a.ts": 2 },
    "out.json": { "../a.ts": 1 },
    "half.json": { "a.ts": 1.5 },
  });
  assert.deepEqual([...loadManifest(join(folder, "good.json"))], [["src/a.ts", 3]]);
  assert.throws(() => loadManifest(join(folder, "twice.json")), { name: "ConfigError", message: /listed twice/ });
  assert.throws(() => loadManifest(join(folder, "out.json")), /must not contain \.\./);
  assert.throws(() => loadManifest(join(folder, "half.json")), /half\.json:\n {2}\["a\.ts"\]/);
  assert.throws(() => loadManifest(join(folder, "none.json")), /Cannot read .*none\.json: ENOENT/);
});
