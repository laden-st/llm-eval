import { TargetError } from "../contracts.ts";
import type { TargetErrorCode, TargetOutput } from "../contracts.ts";
import type { Store } from "../db/insert.ts";
import { readCachedResponse, writeCachedResponse } from "../db/response-cache.ts";
import type { StopReason } from "../db/runs.ts";
import type { Budget, Reservation } from "../pricing/budget.ts";
import { requestBound } from "../pricing/estimate.ts";
import type { PaidRequest } from "../pricing/estimate.ts";
import { isPeak } from "../pricing/peak.ts";
import { callCost, priceOf } from "../pricing/snapshot.ts";
import type { Pricing } from "../pricing/snapshot.ts";
import type { Env } from "../process.ts";
import { callChat, chatRequest } from "./openai.ts";
import type { ChatMessages, ChatModel } from "./openai.ts";

/** What all questions of a run share, those to its target and those to its judges. */
export interface AskContext {
  store: Store;
  pricing: Pricing;
  budget: Budget;
  env: Env;
  requireOffPeak: boolean;
  /** `false` for `--no-cache`: answers are not looked up, but still written. */
  readCache: boolean;
  signal: AbortSignal;
  now: () => Date;
  /** For the wait before a retry. */
  random?: (() => number) | undefined;
  warn: (message: string) => void;
  /** The questions that are being asked, by their key. Starts empty. */
  running: Map<string, Promise<unknown>>;
}

/** Why a question was not asked. The whole run has to stop then. */
export type Halt = Extract<StopReason, "budget" | "peak" | "interrupted">;

const HALT_REASONS: Record<Halt, string> = {
  budget: "the next request does not fit below --max-cost",
  peak: "it is peak time, and --require-off-peak is set",
  interrupted: "the run was interrupted",
};

class Halted extends Error {
  readonly reason: Halt;

  constructor(reason: Halt) {
    super(`Stopped: ${HALT_REASONS[reason]}`);
    this.reason = reason;
  }
}

interface Bill {
  /** Something has left for the target, so it can have cost something. */
  sent: boolean;
  /** Of the last request at the peak price; `null` without a price or if its tokens are not known. */
  costNusd: number | null;
  /** Of all requests; `null` without a price. */
  spentNusd: number | null;
  /** When the last request started; `null` without a price or without a request. */
  isPeak: boolean | null;
}

export interface Question<T> {
  /** `null` if the answer must not be cached. */
  key: string | null;
  send: (bill: Bill) => Promise<TargetOutput>;
  /** Makes something of the answer, also of a cached one. An answer for which it throws a `TargetError` is not cached. */
  read: (output: TargetOutput) => T;
}

export interface Answer<T> extends Bill {
  /** Also there if only `read` failed. */
  output: TargetOutput | null;
  value: T | null;
  error: { code: TargetErrorCode; message: string } | null;
  halt: Halt | null;
  responseCacheHit: boolean;
}

/**
 * Asks a question. If the same one is just being asked, it waits for that answer and finds it in the response cache. Otherwise the verdict
 * about equal answers would depend on how many attempts run at the same time.
 */
export async function ask<T>(question: Question<T>, context: AskContext): Promise<Answer<T>> {
  const { key } = question;
  const { running, readCache } = context;
  if (key === null || !readCache) return askNow(question, context);
  const now = () => askNow(question, context);
  const answer = running.get(key)?.then(now, now) ?? now();
  running.set(key, answer);
  try {
    return await answer;
  } finally {
    if (running.get(key) === answer) running.delete(key);
  }
}

/** The way of every question: response cache, peak and Ctrl+C, budget, target, response cache. */
async function askNow<T>({ key, send, read }: Question<T>, context: AskContext): Promise<Answer<T>> {
  const { store, readCache, signal, now } = context;
  const cached = key !== null && readCache ? readCachedResponse(store.db, key, now()) : null;
  const bill: Bill = {
    sent: false,
    costNusd: cached?.costNusd ?? null,
    spentNusd: cached === null ? null : 0,
    isPeak: null,
  };
  const answer = { output: cached?.output ?? null, responseCacheHit: cached !== null };
  try {
    if (answer.output === null) {
      refuseToStart(context);
      answer.output = await send(bill);
    }
    const value = read(answer.output);
    if (cached === null && key !== null) {
      writeCachedResponse(store, key, { output: answer.output, costNusd: bill.costNusd }, now());
    }
    return { ...bill, ...answer, value, error: null, halt: null };
  } catch (error) {
    if (error instanceof Halted) {
      return {
        ...bill,
        ...answer,
        value: null,
        error: { code: "aborted", message: error.message },
        halt: error.reason,
      };
    }
    if (!(error instanceof TargetError)) throw error;
    const { code, message } = error;
    const halt = code === "aborted" && signal.aborted ? "interrupted" : null;
    return { ...bill, ...answer, value: null, error: { code, message }, halt };
  }
}

function refuseToStart({ signal, requireOffPeak, pricing, now }: AskContext): void {
  if (signal.aborted) throw new Halted("interrupted");
  if (requireOffPeak && isPeak(now(), pricing)) throw new Halted("peak");
}

/** For the upper bound of a request. */
export function paidRequest(model: ChatModel, messages: ChatMessages): PaidRequest {
  const bodyBytes = Buffer.byteLength(JSON.stringify(chatRequest(model, messages)));
  return { model: model.model, bodyBytes, maxTokens: model.maxTokens, timeoutMs: model.timeoutMs };
}

/** Asks a chat API. Every request, also a retry, has its own reservation in the budget. */
export async function askChat(
  model: ChatModel,
  messages: ChatMessages,
  bill: Bill,
  context: AskContext,
): Promise<TargetOutput> {
  const { store, pricing, budget, env, signal, now, random, warn } = context;
  const request = paidRequest(model, messages);
  const hasPrice = priceOf(pricing, model.model) !== null;
  const open: { reservation: Reservation | null } = { reservation: null };

  const onRequest = async () => {
    refuseToStart(context);
    const reservation = await budget.reserve(() => requestBound(request, pricing, now()) ?? 0);
    try {
      // Ctrl+C or the peak can have come during the wait. That is also the reason then why nothing fits any more.
      refuseToStart(context);
      if (reservation === null) throw new Halted("budget");
    } catch (error) {
      reservation?.settle(0);
      throw error;
    }
    open.reservation = reservation;
    bill.sent = true;
    const startedAt = now();
    return (usage: TargetOutput["usage"] | null) => {
      // It can throw, for a price and a number of tokens that are both absurd. The reservation has to be open then.
      const cost = usage ? callCost(pricing, model.model, usage, startedAt) : null;
      const spentNusd = hasPrice ? (cost?.spentNusd ?? reservation.boundNusd) : 0;
      reservation.settle(spentNusd);
      open.reservation = null;
      if (!hasPrice) return;
      bill.costNusd = cost?.costNusd ?? null;
      bill.spentNusd = (bill.spentNusd ?? 0) + spentNusd;
      bill.isPeak = isPeak(startedAt, pricing);
      if (spentNusd > reservation.boundNusd) {
        warn(`The API of ${model.model} reports more tokens than a request can have, so --max-cost can be exceeded`);
      }
    };
  };

  try {
    return await callChat(model, messages, {
      env,
      redact: store.redact,
      signal,
      onRequest,
      now,
      ...(random && { random }),
    });
  } finally {
    // Only after an unexpected error. Others could otherwise wait for this reservation without an end.
    open.reservation?.settleUnknown();
  }
}
