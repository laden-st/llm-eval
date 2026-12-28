export type Redact = (text: string) => string;

const REPLACEMENT = "[REDACTED]";
const MIN_SECRET_LENGTH = 8;

/** Variables with such a name are treated as secrets: their values are redacted, and `passEnv` may not name them. */
export function isSecretName(name: string): boolean {
  // PWD and OLDPWD are the working directory of a shell.
  return /KEY|TOKEN|SECRET|PASS|PWD|CREDENTIAL/i.test(name) && !/^(?:OLD)?PWD$/i.test(name);
}

/*
 * The text comes from models and programs, so every pattern has to stay fast on a hostile megabyte: none may scan far ahead
 * from many starting points and then fail.
 */

/**
 * Where a key can begin: not inside a word, so that `task-...` is left alone. The letter or digit before it can also be the end
 * of an escape: `\n` in a text that is itself JSON, `%20` in a URL, or a colour of the terminal, as it is or in JSON.
 */
const START = String.raw`(?:(?<![A-Za-z0-9])|(?<=\\[bfnrt]|\\u[0-9A-Fa-f]{4}|%[0-9A-Fa-f]{2}|(?:\x1b|\\u001[bB])\[[0-9;:?]{0,20}[A-Za-z]))`;
const KNOWN_KEYS = new RegExp(
  `${START}(?:${[
    "sk-[A-Za-z0-9_-]{16,}",
    "gh[opsur]_[A-Za-z0-9]{20,}",
    "github_pat_[A-Za-z0-9_]{20,}",
    "glpat-[A-Za-z0-9_-]{20,}",
    "(?:AKIA|ASIA)[A-Z0-9]{16}",
    "AIza[A-Za-z0-9_-]{35}",
    "hf_[A-Za-z0-9]{30,}",
    "npm_[A-Za-z0-9]{36}",
    "xox[a-z]-[A-Za-z0-9-]{10,}",
  ].join("|")})`,
  "g",
);
/** All that is joined with dots after the start of a JWT. Whether it is one is decided by `isJwt()`, to stay linear. */
const JWT = new RegExp(`${START}eyJ[A-Za-z0-9_.-]*`, "g");
const BEARER = new RegExp(`${START}(Bearer\\s+)([A-Za-z0-9._~+/=-]{8,})`, "gi");
/** Not beyond a quote or a backslash: in JSON, the next `@` can belong to another string. */
const URL_PASSWORD = /(:\/\/[^\s/:@"'<>\\]{0,100}:)[^\s/@"'<>\\]{1,200}@/g;
const PRIVATE_KEY =
  /-----BEGIN (?:[A-Z]+ ){0,3}PRIVATE KEY-----[\s\S]*?(?=-----|$)(?:-----END (?:[A-Z]+ ){0,3}PRIVATE KEY-----)?/g;

/**
 * Builds the function that replaces secrets with `[REDACTED]`: the values of the variables in `keyNames` (every
 * `apiKeyEnv`) and of all variables with a secret-like name, and texts that look like a known kind of key. A `Bearer` or `sk-`
 * token without a digit looks like words (see `hasDigit()`) and is found only as the value of a variable.
 */
export function createRedactor(env: Record<string, string | undefined>, keyNames: Iterable<string>): Redact {
  const wanted = new Set([...keyNames].map((name) => name.toUpperCase()));
  const values = new Set<string>();
  for (const [name, raw] of Object.entries(env)) {
    // Names are compared without case, because Windows does the same.
    if (!wanted.has(name.toUpperCase()) && !isSecretName(name)) continue;
    const value = raw?.trim() ?? "";
    if (value.length < MIN_SECRET_LENGTH) continue;
    values.add(value);
    // The same secret as a program prints it inside JSON.
    values.add(JSON.stringify(value).slice(1, -1));
  }
  // The longest first: a secret that is a part of another one must not leave the rest of the longer one behind.
  const secrets = [...values].toSorted((a, b) => b.length - a.length);

  return (text) => {
    let result = text;
    for (const secret of secrets) result = result.replaceAll(secret, REPLACEMENT);
    return result
      .replace(PRIVATE_KEY, REPLACEMENT)
      .replace(URL_PASSWORD, `$1${REPLACEMENT}@`)
      .replace(JWT, (match) => (isJwt(match) ? REPLACEMENT : match))
      .replace(BEARER, (match, scheme: string, token: string) => (hasDigit(token) ? scheme + REPLACEMENT : match))
      .replace(KNOWN_KEYS, (match) => (match.startsWith("sk-") && !hasDigit(match) ? match : REPLACEMENT));
  };
}

/**
 * Redacts every string inside a value, also the keys of objects, and a number that is a secret. For use before JSON is made,
 * where nothing is escaped yet. A date becomes the text that `JSON.stringify` and a column of the database would give it.
 */
export function redactDeep(redact: Redact, value: unknown): unknown {
  if (typeof value === "string") return redact(value);
  if (typeof value === "number") return redact(String(value)) === String(value) ? value : REPLACEMENT;
  if (value instanceof Date) return redact(value.toISOString());
  if (Array.isArray(value)) return value.map((item) => redactDeep(redact, item));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key), redactDeep(redact, item)]));
  }
  return value;
}

function isJwt(text: string): boolean {
  return text.length >= 30 && text.split(".").length >= 3;
}

/** Tells a key from words for `Bearer` and `sk-`: `Bearer authentication` and `docs/sk-learn-user-guide.md` are left alone. */
function hasDigit(text: string): boolean {
  return /\d/.test(text);
}
