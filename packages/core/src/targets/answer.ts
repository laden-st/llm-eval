import { normalizePath, TargetError } from "../contracts.ts";
import type { Target, TargetOutput } from "../contracts.ts";
import { redactDeep } from "../redact.ts";
import type { Redact } from "../redact.ts";

/** Far more than an answer needs, and far less than what the recursion in `redactDeep()` can take. */
const MAX_DEPTH = 500;
const MAX_QUOTE = 1000;
/** For one answer over HTTP. The longest answer of a model (`maxTokens`) has a few megabytes. */
export const MAX_BODY_BYTES = 32 * 1024 * 1024;

type FilePlace = NonNullable<Extract<Target, { type: "cli" }>["files"]>;

/** The redacted text of an answer, and its value if it is JSON. */
export function readText(raw: string, redact: Redact): Pick<TargetOutput, "text" | "json"> {
  const text = redact(raw);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { text };
  }
  const json = redactJson(parsed, redact);
  // An escape such as `\u002d` can hide a key in the text. What was found only after parsing must not stay there.
  return { text: JSON.stringify(json) === JSON.stringify(parsed) ? text : JSON.stringify(json), json };
}

export function redactJson(value: unknown, redact: Redact): unknown {
  if (isDeeper(value, MAX_DEPTH)) {
    throw new TargetError("invalid_json", `The JSON of the answer has more than ${MAX_DEPTH} levels`);
  }
  return redactDeep(redact, value);
}

function isDeeper(value: unknown, levels: number): boolean {
  if (typeof value !== "object" || value === null) return false;
  return levels === 0 || Object.values(value).some((item) => isDeeper(item, levels - 1));
}

/**
 * The ranked files of an answer, as they stand there: a file can come twice. This runs after the lookup in the response cache, so
 * a corrected `files:` works for cached answers too.
 */
export function rankedFiles({ json }: Pick<TargetOutput, "json">, place: FilePlace): string[] {
  const list = place.list === "" ? json : memberOf(json, place.list);
  if (!Array.isArray(list)) {
    throw new TargetError("invalid_json", `The answer has no list at ${place.list === "" ? "its root" : place.list}`);
  }
  return list.map((entry, index) => {
    const path = memberOf(entry, place.path);
    if (typeof path !== "string" || path === "") {
      throw new TargetError("invalid_json", `Entry ${index + 1} of the list has no text at ${place.path}`);
    }
    return normalizePath(path);
  });
}

/** `a.b` is the member `b` of the member `a`. */
function memberOf(value: unknown, names: string): unknown {
  return names
    .split(".")
    .reduce<unknown>(
      (parent, name) =>
        typeof parent === "object" && parent !== null && Object.hasOwn(parent, name)
          ? (parent as Record<string, unknown>)[name]
          : undefined,
      value,
    );
}

/** The end of a text for an error message. It is redacted before it is cut, because half a key would not be found any more. */
export function quoteEnd(text: string, redact: Redact): string {
  const clean = redact(text).trim();
  if (clean === "") return "";
  return `: ${clean.length > MAX_QUOTE ? "..." : ""}${clean.slice(-MAX_QUOTE)}`;
}

/** For the output of a program that was stopped: in its last line, a key can be there only in part. */
export function finishedLines(text: string): string {
  return text.slice(0, text.lastIndexOf("\n") + 1);
}

/** `fetch`, but reading a body that is too long ends with an error and does not fill the memory. */
export async function limitedFetch(url: string | URL, init?: RequestInit): Promise<Response> {
  const response = await fetch(url, init);
  if (!response.body) return response;
  let bytes = 0;
  const counted = response.body.pipeThrough(
    new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        if (bytes <= MAX_BODY_BYTES) controller.enqueue(chunk);
        else controller.error(new TargetError("output_limit", `The answer has more than ${MAX_BODY_BYTES} bytes`));
      },
    }),
  );
  // `fetch` has already unpacked the body, but its headers still describe the packed one.
  const headers = new Headers(response.headers);
  headers.delete("content-encoding");
  headers.delete("content-length");
  return new Response(counted, { status: response.status, statusText: response.statusText, headers });
}
