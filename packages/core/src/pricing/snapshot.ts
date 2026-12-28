import { fileURLToPath } from "node:url";

import { z } from "zod";

import type { Usage } from "../contracts.ts";
import { readJson, validate } from "../read-file.ts";
import { isPeak } from "./peak.ts";

/** Six decimals, so that a price is a whole number of 10^-12 USD per token and costs are computed without rounding errors. */
const usdPerMillion = z.number().min(0).max(1_000_000).multipleOf(0.000001);

const rates = z
  .strictObject({ cacheHit: usdPerMillion, cacheMiss: usdPerMillion, output: usdPerMillion })
  .refine((price) => price.cacheHit <= price.cacheMiss, "A cache hit must not cost more than a miss");

export type Rates = z.infer<typeof rates>;

const modelPrice = z
  .strictObject({ peak: rates, offPeak: rates })
  .refine(
    ({ peak, offPeak }) =>
      offPeak.cacheHit <= peak.cacheHit && offPeak.cacheMiss <= peak.cacheMiss && offPeak.output <= peak.output,
    "The peak price must not be lower than the off-peak price",
  );

/** The start is a part of the window, the end is not. */
const peakWindow = z
  .strictObject({
    start: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
    end: z.string().regex(/^(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)$/),
  })
  .refine((window) => window.start < window.end, "The start must be before the end");

const pricingFileSchema = z.strictObject({
  source: z.string().optional(),
  usdPerMillionTokens: z.record(z.string().min(1), modelPrice),
  peakWindowsUtc: z.array(peakWindow),
});

const period = z
  .strictObject({ first: z.iso.date(), last: z.iso.date() })
  .refine(({ first, last }) => first <= last, "The first day must not be after the last");

const holidaysFileSchema = z.strictObject({
  source: z.string().optional(),
  years: z
    .record(z.string().regex(/^\d{4}$/), z.array(period))
    .refine(
      (years) =>
        Object.entries(years).every(([year, periods]) =>
          periods.every(({ first, last }) => first.startsWith(year) && last.startsWith(year)),
        ),
      "A period must stand under its own year",
    ),
});

/** Prices, peak windows and holidays as a run uses them. Stored with the run, so later changes do not touch old runs. */
export interface Pricing {
  usdPerMillionTokens: z.infer<typeof pricingFileSchema>["usdPerMillionTokens"];
  peakWindowsUtc: z.infer<typeof pricingFileSchema>["peakWindowsUtc"];
  holidays: z.infer<typeof holidaysFileSchema>["years"];
}

const DEFAULT_PRICING = fileURLToPath(new URL("../../data/pricing-deepseek.json", import.meta.url));
const DEFAULT_HOLIDAYS = fileURLToPath(new URL("../../data/cn-holidays.json", import.meta.url));

export function loadPricing(pricingFile = DEFAULT_PRICING, holidaysFile = DEFAULT_HOLIDAYS): Pricing {
  const { usdPerMillionTokens, peakWindowsUtc } = validate(pricingFileSchema, readJson(pricingFile), pricingFile);
  const { years } = validate(holidaysFileSchema, readJson(holidaysFile), holidaysFile);
  return { usdPerMillionTokens, peakWindowsUtc, holidays: years };
}

export function priceOf(pricing: Pricing, model: string): { peak: Rates; offPeak: Rates } | null {
  // Not only `[model]`: a model named "constructor" has no price.
  return Object.hasOwn(pricing.usdPerMillionTokens, model) ? (pricing.usdPerMillionTokens[model] ?? null) : null;
}

/** Whole nUSD (10^-9 USD), rounded up. */
export function costOf(usage: Usage, price: Rates): number {
  const hit = Math.min(usage.promptCacheHitTokens, usage.promptTokens);
  return toNusd(
    hit * perToken(price.cacheHit) +
      (usage.promptTokens - hit) * perToken(price.cacheMiss) +
      usage.completionTokens * perToken(price.output),
  );
}

/** The most that a request can cost: every byte of the body is at most one token, and none of them is a cache hit. */
export function boundOf(bodyBytes: number, maxTokens: number, price: Rates): number {
  return toNusd(bodyBytes * perToken(price.cacheMiss) + maxTokens * perToken(price.output));
}

export interface CallCost {
  /** At the peak price, for comparing runs. */
  costNusd: number;
  /** At the price of the moment when the request started. */
  spentNusd: number;
  isPeak: boolean;
}

/** `null` for a model without a price: unknown is not free. */
export function callCost(pricing: Pricing, model: string, usage: Usage, startedAt: Date): CallCost | null {
  const price = priceOf(pricing, model);
  if (price === null) return null;
  const peak = isPeak(startedAt, pricing);
  return {
    costNusd: costOf(usage, price.peak),
    spentNusd: costOf(usage, peak ? price.peak : price.offPeak),
    isPeak: peak,
  };
}

/** USD per million tokens to 10^-12 USD per token, a whole number. */
function perToken(usd: number): number {
  return Math.round(usd * 1_000_000);
}

function toNusd(picoUsd: number): number {
  if (!Number.isSafeInteger(picoUsd)) throw new RangeError(`Cannot count this cost exactly: ${picoUsd} * 10^-12 USD`);
  return Math.ceil(picoUsd / 1000);
}
