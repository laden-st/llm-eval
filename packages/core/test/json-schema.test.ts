import assert from "node:assert/strict";
import { test } from "node:test";

import { z } from "zod";

import { jsonSchema } from "../src/json-schema.ts";

const text = { type: "string" };
const strict = { type: "object", properties: { a: text }, additionalProperties: false };

/** The message of the first problem, `null` if the schema is accepted. */
function problem(schema: object): string | null {
  return jsonSchema.safeParse(schema).error?.issues[0]?.message ?? null;
}

test("a schema with a part that zod would ignore is refused, also deep inside", () => {
  const cases: [object, RegExp][] = [
    [{ type: "object", required: ["a"] }, /required property a is not in properties/],
    [{ type: "object", properties: { b: text }, required: ["a"] }, /required property a/],
    [{ type: "object", properties: { b: text }, required: ["constructor"] }, /required property constructor/],
    [{ properties: { a: text }, required: ["a"] }, /properties needs type: object/],
    [{ minLength: 1 }, /minLength needs type: string/],
    [{ minimum: 5 }, /minimum needs type: number or integer/],
    [{ type: "string", minimum: 5 }, /minimum needs type/],
    [{ items: text }, /items needs type: array/],
    [{ type: "array", minItems: 1 }, /need items/],
    [{ type: "array", maxItems: 1 }, /need items/],
    [{ type: "array", items: text, prefixItems: [text] }, /Unrecognized key: "prefixItems"/],
    [{ $ref: "#/$defs/a", required: ["a"], $defs: { a: text } }, /Nothing can stand next to \$ref/],
    [{ $ref: "#/$defs/a/properties/a", $defs: { a: strict } }, /Expected #, #/],
    [{ $ref: "https://example.com/schema.json" }, /Expected #, #/],
    [{ $ref: "#/$defs/constructor" }, /This name cannot be used/],
    [{ $ref: "#/$defs/missing" }, /definition for every \$ref/],
    [{ ...strict, anyOf: [{ type: "object" }] }, /Nothing can stand next to anyOf/],
    [{ ...strict, oneOf: [{ type: "object" }] }, /Nothing can stand next to oneOf/],
    [{ oneOf: [text, true] }, /accepts every value/],
    [{ anyOf: [text, { title: "any" }] }, /accepts every value/],
    [{ $ref: "#/$defs/any", $defs: { any: {} } }, /accepts every value/],
    [{ allOf: [strict, { type: "object" }] }, /Unrecognized key: "allOf"/],
    [{ enum: ["a", "b"], maxLength: 0 }, /Next to enum, only type/],
    [{ enum: ["a"], const: "b" }, /Next to enum, only type/],
    [{ type: "string", enum: ["a", null] }, /A value of enum does not have the type/],
    [{ type: "integer", const: 1.5 }, /A value of const does not have the type/],
    [{ const: { a: 1 } }, /Invalid input/],
    [{ type: "object", patternProperties: { a: text }, additionalProperties: text }, /Next to patternProperties/],
    [{ type: "object", requried: ["a"] }, /Unrecognized key: "requried"/],
    [{ type: "string", format: "phone" }, /Invalid option/],
    [{ type: "number", minimum: "5" }, /expected number/],
    [{ if: {}, else: {} }, /Unrecognized keys/],
  ];
  for (const [schema, message] of cases) {
    assert.match(problem(schema) ?? "accepted", message, JSON.stringify(schema));
    if ("$ref" in schema) continue;
    const nested = { type: "object", properties: { x: { type: "array", items: { anyOf: [schema] } } } };
    assert.match(problem(nested) ?? "accepted", message, `nested ${JSON.stringify(schema)}`);
  }
});

test("a pattern that cannot be used is refused, and the message does not quote it", () => {
  for (const source of ["(sk-test-secret-123456", String.raw`^\p{L}+$`]) {
    const schemas = [
      { type: "string", pattern: source },
      { type: "object", patternProperties: { [source]: text } },
    ];
    for (const schema of schemas) {
      const message = problem(schema) ?? "accepted";
      assert.match(message, /Not a valid regular expression|Invalid key/);
      assert.doesNotMatch(message, /sk-test/);
    }
  }
});

test("a schema that is accepted lets the right values pass and no wrong one", () => {
  const point = { type: "object", properties: { x: { type: "number" } }, required: ["x"], additionalProperties: false };
  const kindA = { type: "object", properties: { kind: { const: "a" } }, additionalProperties: false };
  const kindB = { type: "object", properties: { kind: { const: "b" } }, additionalProperties: false };
  const cases: [object, unknown[], unknown[]][] = [
    [point, [{ x: 1 }], [{}, { x: "1" }, { x: 1, y: 2 }, null, []]],
    [
      { type: "array", items: point, minItems: 1, maxItems: 2 },
      [[{ x: 1 }]],
      [[], [{}], [{ x: 1 }, { x: 1 }, { x: 1 }]],
    ],
    [{ type: "array", items: { type: "integer" }, uniqueItems: true }, [[1, 2]], [[1, 1], [1.5]]],
    [{ type: "array", contains: { const: 1 } }, [[2, 1]], [[], [2]]],
    [{ type: ["string", "null"], minLength: 2 }, ["ab", null], ["a", 1]],
    [{ type: "integer", minimum: 1, exclusiveMaximum: 3 }, [1, 2], [0, 3, 1.5]],
    [{ enum: ["a", 1, null] }, ["a", 1, null], ["b", 2]],
    [{ type: ["string", "null"], enum: ["a", null] }, ["a", null], ["b"]],
    [{ const: "a" }, ["a"], ["b", null]],
    [{ type: "string", pattern: "^a+$" }, ["aa"], ["b"]],
    [{ type: "string", format: "date" }, ["2026-12-27"], ["2026-13-01", "x"]],
    [{ anyOf: [kindA, kindB] }, [{ kind: "a" }, { kind: "b" }], [{ kind: "c" }, { kind: "a", extra: 1 }]],
    [{ oneOf: [text, { type: "string", maxLength: 1 }] }, ["ab"], ["a", 1]],
    [{ $ref: "#/$defs/point", $defs: { point } }, [{ x: 1 }], [{}]],
    [{ type: "object", patternProperties: { "^n": { type: "number" } } }, [{ n1: 1, a: "x" }], [{ n1: "x" }]],
    [{ type: "object", propertyNames: { pattern: "^a" } }, [{ ab: 1 }], [{ b: 1 }]],
    [{ type: "object", properties: { a: text } }, [{}, { a: "x", b: 1 }], [{ a: 1 }]],
    [{ type: "object", properties: { a: { title: "any" } }, required: ["a"] }, [{ a: null }], [{}]],
    // With the default, zod would fill in the missing property and find nothing wrong.
    [{ type: "object", properties: { a: { ...text, default: "x" } }, required: ["a"] }, [{ a: "y" }], [{}]],
  ];
  for (const [schema, right, wrong] of cases) {
    const converted = z.fromJSONSchema(jsonSchema.parse(schema));
    for (const value of right) assert.ok(converted.safeParse(value).success, JSON.stringify([schema, value]));
    for (const value of wrong) assert.ok(!converted.safeParse(value).success, JSON.stringify([schema, value]));
  }
});
