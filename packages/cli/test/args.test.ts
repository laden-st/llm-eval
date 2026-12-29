import assert from "node:assert/strict";
import { test } from "node:test";

import { parseCompare, parseEstimate, parseExport, parseRun, parseServe, parseUsd } from "../src/args.ts";

const refuses = (work: () => unknown, message: RegExp) => assert.throws(work, { name: "ConfigError", message });

test("--max-cost becomes whole nUSD without a rounding error", () => {
  const amounts: [string, number][] = [
    ["0", 0],
    ["1", 1_000_000_000],
    ["0.07", 70_000_000],
    ["0.000000001", 1],
    ["1.005", 1_005_000_000],
    ["4.35", 4_350_000_000],
    ["1234.567890123", 1_234_567_890_123],
    ["9007199.254740991", Number.MAX_SAFE_INTEGER],
  ];
  for (const [text, nusd] of amounts) assert.equal(parseUsd(text), nusd, text);
});

test("--max-cost refuses what is no exact amount", () => {
  const wrong = [
    "-1",
    "-0",
    "NaN",
    "Infinity",
    "1e3",
    "0x10",
    "",
    " 1",
    "1,5",
    ".5",
    "1.",
    "0.0000000001",
    "$1",
    "1\n",
  ];
  for (const text of wrong) refuses(() => parseUsd(text), /--max-cost must be an amount in USD/);
  refuses(() => parseUsd("9007199.254740992"), /too large/);
  refuses(() => parseRun(["s.yaml", "--max-cost=-1"]), /must be an amount/);
  refuses(() => parseRun(["s.yaml", "--max-cost", "-1"]), /--max-cost/);
});

test("run has the defaults of the documentation and takes every flag", () => {
  assert.deepEqual(parseRun(["s.yaml"]), {
    suite: "s.yaml",
    root: undefined,
    db: undefined,
    target: undefined,
    k: undefined,
    baseline: null,
    maxCostNusd: null,
    concurrency: undefined,
    label: null,
    requireOffPeak: false,
    readCache: true,
    failOnRegression: false,
  });
  const flags = "--target t --k 3 --concurrency 8 --baseline latest --max-cost 0.5 --label x --root r --db d".split(
    " ",
  );
  assert.deepEqual(parseRun(["s.yaml", ...flags, "--require-off-peak", "--no-cache", "--fail-on-regression"]), {
    suite: "s.yaml",
    root: "r",
    db: "d",
    target: "t",
    k: 3,
    baseline: "latest",
    maxCostNusd: 500_000_000,
    concurrency: 8,
    label: "x",
    requireOffPeak: true,
    readCache: false,
    failOnRegression: true,
  });
});

test("wrong arguments are refused with their name", () => {
  refuses(() => parseRun([]), /Expected <suite>, got 0/);
  refuses(() => parseRun(["a", "b"]), /got 2/);
  refuses(() => parseRun(["a", "--colour"]), /--colour/);
  refuses(() => parseRun(["a", "--no-cache=yes"]), /--no-cache/);
  refuses(() => parseRun(["a", "--fail-on-regression"]), /needs --baseline/);
  refuses(() => parseRun(["a", "--baseline", "last"]), /--baseline must be a whole number from 1, not "last"/);
  for (const k of ["0", "1.5", "x", "1e1", "99999999999999999999"])
    refuses(() => parseRun(["a", "--k", k]), /--k must/);
  refuses(() => parseEstimate(["a", "--concurrency", "1"]), /--concurrency/);
  refuses(() => parseCompare(["1"]), /Expected <a> <b>, got 1/);
  refuses(() => parseCompare(["1", "two"]), /<b> must be a whole number/);
  refuses(() => parseCompare(["1", "2", "--format", "html"]), /--format must be one of terminal, markdown, json/);
  refuses(() => parseExport(["1", "--fail-on-regression"]), /--fail-on-regression/);
  for (const port of ["", "-1", "65536", "80.5", "0x50", "1e3", " 80", "080000", "127.0.0.1:80", "http"])
    refuses(() => parseServe([`--port=${port}`]), /--port must be a whole number from 0 to 65535/);
  refuses(() => parseServe(["--host", "0.0.0.0"]), /--host/);
  assert.deepEqual(parseServe([]), { root: undefined, db: undefined, port: 4173 });
  assert.deepEqual(parseServe(["--port", "0", "--db", "x"]), { root: undefined, db: "x", port: 0 });
  assert.equal(parseServe(["--port", "65535"]).port, 65_535);
  assert.deepEqual(parseExport(["4", "--against", "2", "--format", "json"]), {
    root: undefined,
    db: undefined,
    run: 4,
    against: 2,
    format: "json",
  });
});
