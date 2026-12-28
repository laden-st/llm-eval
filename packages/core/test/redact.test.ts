import assert from "node:assert/strict";
import { test } from "node:test";

import { createRedactor, isSecretName, redactDeep } from "../src/index.ts";

const redact = createRedactor({}, []);

test("known kinds of keys are replaced", () => {
  const cases = {
    "key sk-test-secret-123456.": "key [REDACTED].",
    "my_sk-test-secret-123456": "my_[REDACTED]",
    [`ghp_${"a1".repeat(18)}`]: "[REDACTED]",
    [`github_pat_${"a1".repeat(20)}`]: "[REDACTED]",
    "id=AKIAIOSFODNN7EXAMPLE;": "id=[REDACTED];",
    "xoxb-1234567890-abc": "[REDACTED]",
    [`AIza${"a1-_x".repeat(7)}`]: "[REDACTED]",
    [`glpat-${"a1".repeat(10)}`]: "[REDACTED]",
    [`hf_${"ab".repeat(17)}`]: "[REDACTED]",
    [`ghp_${"ab".repeat(18)}`]: "[REDACTED]",
    AKIAIOSFODNNZEXAMPLE: "[REDACTED]",
    [`npm_${"a1".repeat(18)}`]: "[REDACTED]",
    "Authorization: Bearer abc.DEF-123": "Authorization: Bearer [REDACTED]",
    "authorization: bearer abcdefgh12": "authorization: bearer [REDACTED]",
    "eyJhbGciOiJI.eyJzdWIiOiIx.SflKxwRJSM": "[REDACTED]",
    "jwt_eyJhbGciOiJI.eyJzdWIiOiIx.SflKxwRJSM": "jwt_[REDACTED]",
    "https://user:pa55word@example.com/x": "https://user:[REDACTED]@example.com/x",
    "redis://:pa55word@host": "redis://:[REDACTED]@host",
    "a -----BEGIN RSA PRIVATE KEY-----\nMII-x\n-----END RSA PRIVATE KEY----- b": "a [REDACTED] b",
    "cut off: -----BEGIN PRIVATE KEY-----\nMIIabc": "cut off: [REDACTED]",
  };
  for (const [text, expected] of Object.entries(cases)) {
    assert.equal(redact(text), expected);
    assert.equal(redact(expected), expected, "a second pass changes nothing");
  }
});

test("a key is found after an escape: in a text that is JSON, in a URL, after a colour", () => {
  const jwt = "eyJhbGciOiJI.eyJzdWIiOiIx.SflKxwRJSM";
  for (const key of ["sk-test-secret-123456", `ghp_${"a1".repeat(18)}`, jwt]) {
    for (const before of ["\n", "\t", "\r\n", "\u0001", "\x1b[32m", "\x1b[01;31m\x1b[K", "\x1b[38:5:1m", "\x1b[?25l"]) {
      assert.equal(redact(JSON.stringify(`x${before}${key}`)), JSON.stringify(`x${before}[REDACTED]`));
      assert.equal(redact(`x${before}${key}`), `x${before}[REDACTED]`);
    }
    assert.equal(redact(`q=%20${key}`), "q=%20[REDACTED]");
  }
  assert.equal(redact(JSON.stringify("x\nBearer abcdefgh12")), JSON.stringify("x\nBearer [REDACTED]"));
});

test("names of files and ordinary words are left alone", () => {
  for (const text of [
    "src/task-notification-service.ts",
    "src/task-notification-service2.ts",
    "docs/sk-learn-user-guide-pages.md",
    "risk-assessment-2026-report.md",
    "C:\\new\\task-force-2026-final-report.md",
    "eyJ.is.not.a.token",
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.only-two-parts",
    '{"url":"http://localhost:3000","email":"x@example.com"}',
    '{"registry":"http://localhost:4873","dependencies":["@scope/a"]}',
    String.raw`{\"url\":\"http://localhost:3000\",\"email\":\"x@example.com\"}`,
    "Bearer authentication is used",
    "http://localhost:3000/a@b",
  ]) {
    assert.equal(redact(text), text);
  }
});

test("values of variables are replaced: by secret-like name, and by the name in apiKeyEnv", () => {
  const env = {
    MY_PROVIDER: "correct-horse-battery",
    GITHUB_TOKEN: "no known pattern",
    db_password: " with spaces around ",
    SHORT_KEY: "abc1234",
    HOME: "/home/somebody",
    EMPTY_SECRET: undefined,
  };
  const text = "correct-horse-battery, no known pattern, with spaces around, abc1234, /home/somebody";
  assert.equal(
    createRedactor(env, ["my_provider"])(text),
    "[REDACTED], [REDACTED], [REDACTED], abc1234, /home/somebody",
  );
  assert.match(createRedactor(env, [])(text), /^correct-horse-battery/);
});

test("a secret that is a part of a longer one leaves nothing of it behind", () => {
  assert.equal(
    createRedactor({ A_KEY: "12345678", B_KEY: "12345678-and-more" }, [])("12345678-and-more"),
    "[REDACTED]",
  );
});

test("a secret with a quote is found as it is and as JSON prints it", () => {
  const secret = 'pass"word\\1';
  const redactValue = createRedactor({ A_KEY: secret }, []);
  assert.equal(redactValue(`x ${secret} y`), "x [REDACTED] y");
  assert.equal(redactValue(JSON.stringify({ value: secret })), '{"value":"[REDACTED]"}');
});

test("redactDeep reaches values and keys at every level and keeps the rest", () => {
  const value = { list: [{ "sk-test-secret-123456": "sk-test-secret-123456", n: 1, no: null, yes: true }] };
  assert.deepEqual(redactDeep(redact, value), { list: [{ "[REDACTED]": "[REDACTED]", n: 1, no: null, yes: true }] });
});

test("redactDeep replaces a number that is a secret", () => {
  const redactValue = createRedactor({ PIN_TOKEN: "1234567890" }, []);
  assert.deepEqual(redactDeep(redactValue, { a: 1234567890, b: 12 }), { a: "[REDACTED]", b: 12 });
});

test("redactDeep writes a date as its text and does not lose it", () => {
  const value = { at: new Date("2026-12-28T02:00:00Z") };
  assert.deepEqual(redactDeep(redact, value), { at: "2026-12-28T02:00:00.000Z" });
  const redactDay = createRedactor({ DAY_TOKEN: "2026-12-28" }, []);
  assert.deepEqual(redactDeep(redactDay, value), { at: "[REDACTED]T02:00:00.000Z" });
  assert.throws(() => redactDeep(redact, new Date(Number.NaN)), RangeError);
});

test("a private key without an end does not overflow the stack", () => {
  const text = `x ${"-----BEGIN PRIVATE KEY-----"}${"-a".repeat(8_000_000)}`;
  assert.equal(redact(text), "x [REDACTED]");
});

test("a hostile megabyte does not make a pattern slow", () => {
  const size = 1_000_000;
  for (const part of [
    "sk-",
    "sk-a",
    "eyJaaaaaaaa",
    "eyJaaaaaaaa.",
    "-eyJaaaaaaaa",
    "\\neyJa",
    "%20",
    "\x1b[0;",
    "Bearer ",
    "://a:",
    "a://",
    "-----BEGIN PRIVATE KEY-----",
    "-----BEGIN A ",
    "-a",
    "gho_",
  ]) {
    const text = part.repeat(size / part.length);
    const start = performance.now();
    redact(text);
    // Far above what a linear pattern needs, far below what a quadratic one would take.
    assert.ok(performance.now() - start < 3000, `slow for ${part}`);
  }
});

test("secret-like names", () => {
  for (const name of [
    "OPENAI_API_KEY",
    "GitHub_Token",
    "DB_PASSWORD",
    "AWS_SECRET",
    "GOOGLE_CREDENTIALS",
    "SMTP_PASS",
    "MYSQL_PWD",
  ]) {
    assert.ok(isSecretName(name), name);
  }
  for (const name of ["PATH", "HOME", "LANG", "NODE_ENV", "PWD", "OLDPWD"]) assert.ok(!isSecretName(name), name);
});
