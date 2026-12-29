import { redactDeep } from "../redact.ts";
import type { Redact } from "../redact.ts";
import { asEscape } from "./terminal.ts";

/** What `JSON.stringify()` leaves as it is, although a terminal obeys it. All of them can only stand inside a text. */
const LEFT_BY_JSON = /[\u007f-\u009f\p{Bidi_Control}\u2028\u2029]/gu;

/** JSON for other programs. An unknown value is `null`, and so are `NaN` and `Infinity`, which JSON does not have. */
export function toJson(value: unknown, redact: Redact): string {
  return `${JSON.stringify(redactDeep(redact, value), null, 2).replace(LEFT_BY_JSON, asEscape)}\n`;
}
