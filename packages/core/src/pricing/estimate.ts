import { ConfigError } from "../contracts.ts";
import { holidayWarning, touchesPeak } from "./peak.ts";
import { boundOf, priceOf } from "./snapshot.ts";
import type { Pricing } from "./snapshot.ts";

export interface PaidRequest {
  model: string;
  /** The length of the request body in bytes. */
  bodyBytes: number;
  maxTokens: number;
  timeoutMs: number;
}

/** What to reserve in the budget for a request that starts at `at`; `null` without a price. */
export function requestBound(request: PaidRequest, pricing: Pricing, at: Date): number | null {
  const price = priceOf(pricing, request.model);
  if (price === null) return null;
  const peak = touchesPeak(at, new Date(at.getTime() + request.timeoutMs), pricing);
  return boundOf(request.bodyBytes, request.maxTokens, peak ? price.peak : price.offPeak);
}

export interface Estimate {
  /** The upper bound of the whole run; `null` if a model has no price. */
  boundNusd: number | null;
  unpricedModels: string[];
  warnings: string[];
}

/**
 * The most that a run can cost. `times` is how often a request can be sent, with all attempts and retries. Everything is
 * counted at the peak price, because nobody knows how long the run will take.
 */
export function estimateRun(
  requests: (PaidRequest & { times: number })[],
  pricing: Pricing,
  { maxCostNusd, at }: { maxCostNusd: number | null; at: Date },
): Estimate {
  let total = 0;
  const unpriced = new Set<string>();
  for (const { model, bodyBytes, maxTokens, times } of requests) {
    const price = priceOf(pricing, model);
    if (price === null) unpriced.add(model);
    else total += times * boundOf(bodyBytes, maxTokens, price.peak);
  }
  const unpricedModels = [...unpriced];
  if (maxCostNusd !== null && unpricedModels.length > 0) {
    throw new ConfigError(`--max-cost needs a price for every model. Without a price: ${unpricedModels.join(", ")}`);
  }
  const warning = holidayWarning(at, pricing);
  return {
    boundNusd: unpricedModels.length > 0 ? null : total,
    unpricedModels,
    warnings: warning === null ? [] : [warning],
  };
}
