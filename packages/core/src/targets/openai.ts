import { setTimeout as sleep } from "node:timers/promises";

import { z } from "zod";

import { ConfigError, TargetError, usageSchema } from "../contracts.ts";
import type { Target, TargetErrorCode, TargetOutput, Usage } from "../contracts.ts";
import type { Env } from "../process.ts";
import type { Redact } from "../redact.ts";
import { limitedFetch, quoteEnd, readText } from "./answer.ts";

/** For the upper bound of a run, see `estimateRun()`. */
export const MAX_TRIES = 3;
/** The random wait before the second try is at most this long, and twice as long before the third. */
const BACKOFF_MS = 1000;
/** If the server asks for a longer wait, the request is given up. */
const MAX_RETRY_AFTER_MS = 60_000;
/** More than any model can take or write. A price times such a number could not be counted exactly. */
const MAX_TOKENS_REPORTED = 10_000_000;
/** The API stopped in the middle of the answer. */
const INTERRUPTED = new Set(["insufficient_system_resource", "aborted"]);

type OpenaiTarget = Extract<Target, { type: "openai-compat" }>;
export type ChatMessages = OpenaiTarget["messages"];

/** What a request needs of a target. The settings of a judge fit too, where `thinking: null` leaves the parameter out. */
export type ChatModel = Omit<OpenaiTarget, "id" | "type" | "messages" | "thinking" | "responseFormat"> & {
  thinking?: OpenaiTarget["thinking"] | null;
  responseFormat?: OpenaiTarget["responseFormat"];
};

/** The body of a request. A parameter that is not set is not sent. */
export function chatRequest(model: ChatModel, messages: ChatMessages): Record<string, unknown> {
  const parameters = {
    model: model.model,
    messages,
    max_tokens: model.maxTokens,
    temperature: model.temperature,
    top_p: model.topP,
    seed: model.seed,
    reasoning_effort: model.reasoningEffort,
    thinking: model.thinking ? { type: model.thinking } : undefined,
    response_format: model.responseFormat ? { type: model.responseFormat } : undefined,
  };
  return Object.fromEntries(Object.entries(parameters).filter(([, value]) => value !== undefined));
}

export interface ChatContext {
  env: Env;
  redact: Redact;
  signal?: AbortSignal | undefined;
  /**
   * Awaited before each HTTP request, also before a retry: the place to reserve the budget. What it returns is called once when
   * the request is over, with its tokens, or with `null` if nobody knows whether it was billed.
   */
  onRequest?: () => Promise<(usage: Usage | null) => void>;
  now?: () => Date;
  random?: () => number;
}

/** What one HTTP request came to. */
interface Outcome {
  result: TargetOutput | TargetError;
  usage: Usage | null;
  /** `null` if another try makes no sense, otherwise the least time to wait before it. */
  retryAfterMs: number | null;
}

/** Asks an OpenAI-compatible API, at most three times. The latency is that of the request that was answered. */
export async function callChat(model: ChatModel, messages: ChatMessages, context: ChatContext): Promise<TargetOutput> {
  const key = context.env[model.apiKeyEnv]?.trim();
  if (!key) throw new ConfigError(`The variable ${model.apiKeyEnv} is not set`);
  return askUntilAnswered(1, model, key, JSON.stringify(chatRequest(model, messages)), context);
}

async function askUntilAnswered(
  tries: number,
  model: ChatModel,
  key: string,
  body: string,
  context: ChatContext,
): Promise<TargetOutput> {
  const { signal, onRequest, random = Math.random } = context;
  const settle = await onRequest?.();
  const { result, usage, retryAfterMs } = await request(model, key, body, context);
  settle?.(usage);
  if (!(result instanceof TargetError)) return result;
  if (retryAfterMs === null || tries === MAX_TRIES) {
    throw tries === 1 ? result : new TargetError(result.code, `${result.message} (after ${tries} tries)`);
  }
  const wait = Math.max(retryAfterMs, random() * BACKOFF_MS * 2 ** (tries - 1));
  await sleep(wait, undefined, { signal }).catch(() => {
    throw aborted();
  });
  return askUntilAnswered(tries + 1, model, key, body, context);
}

const aborted = () => new TargetError("aborted", "The request was stopped");
/** For a request that was refused or not sent. */
const NOT_BILLED: Usage = { promptTokens: 0, promptCacheHitTokens: 0, completionTokens: 0 };

async function request(model: ChatModel, key: string, body: string, context: ChatContext): Promise<Outcome> {
  const { redact, signal, now = () => new Date() } = context;
  if (signal?.aborted) return failed(aborted(), { usage: NOT_BILLED });
  const timeout = AbortSignal.timeout(model.timeoutMs);
  const startedAt = performance.now();
  let response: Response;
  let text: string;
  try {
    response = await limitedFetch(`${model.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      // Another host must not get the key.
      redirect: "error",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    text = await response.text();
  } catch (error) {
    if (signal?.aborted) return failed(aborted());
    // The answer is too long.
    if (error instanceof TargetError) return failed(error);
    const { name, message } = connectionProblem(error);
    // `fetch` has limits of its own: 5 minutes until the headers, and between two parts of the body.
    const isSilent = name === "UND_ERR_HEADERS_TIMEOUT" || name === "UND_ERR_BODY_TIMEOUT";
    if (timeout.aborted || isSilent) {
      const why = isSilent ? ", because fetch waits at most 5 minutes for a sign of the server" : "";
      const after = Math.round(performance.now() - startedAt);
      return failed(new TargetError("timeout", `No complete answer after ${after} ms${why}`));
    }
    // A redirect comes again. Whether a lost request was billed is not known.
    return failed(new TargetError("network", redact(`No answer: ${message}`)), {
      retryAfterMs: message === "unexpected redirect" ? null : 0,
    });
  }
  const latencyMs = performance.now() - startedAt;

  if (!response.ok) {
    const { status } = response;
    const wait = status === 429 || status >= 500 ? retryAfter(response.headers.get("retry-after"), now()) : null;
    const tooLong = wait !== null && wait > MAX_RETRY_AFTER_MS;
    const asked = tooLong ? `, asks to wait ${Math.ceil(wait / 1000)} s` : "";
    return failed(new TargetError("http_status", `HTTP ${status}${asked}${quoteEnd(text, redact)}`), {
      usage: status < 500 ? NOT_BILLED : null,
      retryAfterMs: tooLong ? null : wait,
    });
  }
  return readAnswer(text, latencyMs, model, redact);
}

function failed(result: TargetError, known: Partial<Omit<Outcome, "result">> = {}): Outcome {
  return { result, usage: null, retryAfterMs: null, ...known };
}

/** `fetch` says only "fetch failed" and has the reason in `cause`. */
function connectionProblem(error: unknown): { name: string; message: string } {
  const { cause = error } = error as { cause?: unknown };
  const { code, message } = cause as { code?: unknown; message?: unknown };
  // The code, if there is one: some messages of Node are only a list of addresses.
  const name = typeof code === "string" ? code : "";
  return { name, message: name || String(message) };
}

/** Seconds or a date. 0 without the header, so that only the random wait counts. */
function retryAfter(header: string | null, now: Date): number {
  if (header === null) return 0;
  const ms = /^\s*\d+\s*$/.test(header) ? Number(header) * 1000 : Date.parse(header) - now.getTime();
  return Number.isNaN(ms) ? 0 : Math.max(0, ms);
}

const chatAnswer = z.object({
  model: z.string().nullish(),
  system_fingerprint: z.string().nullish(),
  choices: z
    .array(z.object({ finish_reason: z.string().nullish(), message: z.object({ content: z.string().nullish() }) }))
    .min(1),
  usage: z.unknown().optional(),
});

function readAnswer(text: string, latencyMs: number, model: ChatModel, redact: Redact): Outcome {
  let answer: z.infer<typeof chatAnswer>;
  try {
    answer = chatAnswer.parse(JSON.parse(text));
  } catch {
    return failed(new TargetError("invalid_json", `This is not the answer of a chat API${quoteEnd(text, redact)}`));
  }
  const [choice] = answer.choices;
  const content = choice?.message.content ?? "";
  const finishReason = choice?.finish_reason ?? undefined;
  const usage = usageOf(answer.usage);
  const fail = (code: TargetErrorCode, message: string, retryAfterMs: number | null = null): Outcome =>
    failed(new TargetError(code, message), { usage, retryAfterMs });

  const blank = content.trim() === "";
  const wantsJson = model.responseFormat === "json_object";
  if (finishReason !== undefined && INTERRUPTED.has(finishReason)) {
    return fail("truncated", `The API stopped in the middle of the answer (${finishReason})`, 0);
  }
  // The same request would only end at the same limit again.
  if (finishReason === "length" && (wantsJson || blank)) {
    return fail("truncated", `The answer was cut off after ${model.maxTokens} tokens (maxTokens)`);
  }
  if (blank) return fail("blank_output", "The answer is blank", 0);

  let read: Pick<TargetOutput, "text" | "json">;
  try {
    read = readText(content, redact);
  } catch (error) {
    if (!(error instanceof TargetError)) throw error;
    return failed(error, { usage });
  }
  if (wantsJson && read.json === undefined) {
    return fail("invalid_json", `The answer is not JSON${quoteEnd(content, redact)}`);
  }
  const result: TargetOutput = {
    ...read,
    latencyMs,
    ...(usage && { usage }),
    ...(answer.model && { responseModel: redact(answer.model) }),
    ...(answer.system_fingerprint && { systemFingerprint: redact(answer.system_fingerprint) }),
    ...(finishReason !== undefined && { finishReason: redact(finishReason) }),
  };
  return { result, usage, retryAfterMs: null };
}

const reportedUsage = z.object({
  prompt_tokens: z.number(),
  completion_tokens: z.number(),
  /** DeepSeek */
  prompt_cache_hit_tokens: z.number().nullish(),
  /** OpenAI */
  prompt_tokens_details: z.object({ cached_tokens: z.number().nullish() }).nullish(),
  completion_tokens_details: z.object({ reasoning_tokens: z.number().nullish() }).nullish(),
});

/** `null` if the API did not report it in a form that can be counted. */
function usageOf(value: unknown): Usage | null {
  const { data } = reportedUsage.safeParse(value);
  if (!data) return null;
  const reasoningTokens = data.completion_tokens_details?.reasoning_tokens;
  const usage = usageSchema.safeParse({
    promptTokens: data.prompt_tokens,
    promptCacheHitTokens: data.prompt_cache_hit_tokens ?? data.prompt_tokens_details?.cached_tokens ?? 0,
    completionTokens: data.completion_tokens,
    ...(typeof reasoningTokens === "number" && { reasoningTokens }),
  });
  if (!usage.data || Object.values(usage.data).some((count = 0) => count > MAX_TOKENS_REPORTED)) return null;
  return usage.data;
}
