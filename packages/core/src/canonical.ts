import { hash } from "node:crypto";

/**
 * JSON with sorted keys, so that equal values give equal text. A property that is `undefined` counts as missing, as in
 * `JSON.stringify`. What JSON would silently turn into something else (`NaN`, a `Map`, a `Date`) is refused, because two
 * different values would then get the same hash.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  // Not `map`: it skips a hole, and `[ , ]` would get the text of an empty list. Here a hole is `undefined` and refused.
  if (Array.isArray(value)) return `[${Array.from(value, (item) => canonicalJson(item)).join(",")}]`;
  if (typeof value === "object" && isPlainObject(value)) {
    const members = Object.entries(value)
      .filter(([, member]) => member !== undefined)
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, member]) => `${JSON.stringify(key)}:${canonicalJson(member)}`);
    return `{${members.join(",")}}`;
  }
  throw new TypeError(
    `Cannot write ${typeof value === "object" ? "a class instance" : String(value)} as canonical JSON`,
  );
}

export function sha256(text: string): string {
  return hash("sha256", text, "hex");
}

/** The sha256 of the canonical JSON of a value. */
export function hashOf(value: unknown): string {
  return sha256(canonicalJson(value));
}

function isPlainObject(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
