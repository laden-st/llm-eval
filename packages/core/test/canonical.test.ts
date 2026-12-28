import assert from "node:assert/strict";
import { test } from "node:test";

import { canonicalJson, hashOf, sha256 } from "../src/index.ts";

test("equal values give equal text, whatever the order of their keys", () => {
  const one = { b: [1, { y: null, x: "é" }], a: { d: true, c: -0 } };
  const two = { a: { c: 0, d: true }, b: [1, { x: "é", y: null }] };
  assert.equal(canonicalJson(one), '{"a":{"c":0,"d":true},"b":[1,{"x":"é","y":null}]}');
  assert.equal(canonicalJson(two), canonicalJson(one));
});

test("the order of a list counts, and joined texts do not collide", () => {
  assert.notEqual(hashOf([1, 2]), hashOf([2, 1]));
  assert.notEqual(hashOf(["a", "bc"]), hashOf(["ab", "c"]));
  assert.notEqual(hashOf("1"), hashOf(1));
});

test("undefined counts as missing, null does not", () => {
  assert.equal(canonicalJson({ a: 1, b: undefined }), canonicalJson({ a: 1 }));
  assert.notEqual(canonicalJson({ a: 1, b: null }), canonicalJson({ a: 1 }));
});

test("what JSON would change silently is refused", () => {
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, new Map([[1, 2]]), new Date(0), [undefined], 1n]) {
    assert.throws(() => canonicalJson({ value }), TypeError);
  }
});

test("a list with a hole is refused, because it would get the text of another list", () => {
  const onlyHole: unknown[] = [];
  onlyHole.length = 1;
  const holeInside: unknown[] = [1];
  holeInside[2] = 3;
  for (const value of [onlyHole, holeInside]) assert.throws(() => canonicalJson(value), TypeError);
});

test("a key named __proto__ is a key like any other", () => {
  assert.equal(canonicalJson(JSON.parse('{"__proto__":1}')), '{"__proto__":1}');
});

test("sha256 is the usual one", () => {
  assert.equal(sha256("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});
