import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import {
  callCost,
  costOf,
  estimateRun,
  holidayWarning,
  isPeak,
  loadPricing,
  priceOf,
  requestBound,
  touchesPeak,
} from "../src/index.ts";
import { folderWith } from "./helpers.ts";

const pricing = loadPricing();
const peakAt = (time: string) => isPeak(new Date(time), pricing);
const touches = (from: string, until: string) => touchesPeak(new Date(from), new Date(until), pricing);

/** A normal Monday. */
const MONDAY = "2026-12-28";

test("the edges of the peak windows on a working day", () => {
  assert.equal(peakAt(`${MONDAY}T00:59:59.999Z`), false);
  assert.equal(peakAt(`${MONDAY}T01:00:00.000Z`), true);
  assert.equal(peakAt(`${MONDAY}T03:59:59.999Z`), true);
  assert.equal(peakAt(`${MONDAY}T04:00:00.000Z`), false);
  assert.equal(peakAt(`${MONDAY}T05:59:59.999Z`), false);
  assert.equal(peakAt(`${MONDAY}T06:00:00.000Z`), true);
  assert.equal(peakAt(`${MONDAY}T09:59:59.999Z`), true);
  assert.equal(peakAt(`${MONDAY}T10:00:00.000Z`), false);
});

test("weekends and holidays are off-peak", () => {
  assert.equal(peakAt("2026-12-26T02:00:00Z"), false, "a Saturday");
  assert.equal(peakAt("2026-02-14T02:00:00Z"), false, "a Saturday on which China works");
  assert.equal(peakAt("2026-09-20T02:00:00Z"), false, "a Sunday on which China works");
  assert.equal(peakAt("2026-10-01T02:00:00Z"), false, "the first day of a holiday, a Thursday");
  assert.equal(peakAt("2026-10-07T02:00:00Z"), false, "the last day of a holiday, a Wednesday");
  assert.equal(peakAt("2026-10-08T02:00:00Z"), true, "the day after it");
  assert.equal(peakAt("2027-06-09T02:00:00Z"), false, "a holiday of one day, a Wednesday");
});

test("the holidays of 2027 add up to the 29 days of D5", () => {
  const days = pricing.holidays["2027"]?.map(
    ({ first, last }) => (Date.parse(last) - Date.parse(first)) / 86_400_000 + 1,
  );
  assert.equal(
    days?.reduce((sum, count) => sum + count, 0),
    29,
  );
});

test("a year without a list counts its weekdays as normal days and warns", () => {
  const newYear = new Date("2029-01-01T02:00:00Z");
  assert.equal(isPeak(newYear, pricing), true);
  assert.match(holidayWarning(newYear, pricing) ?? "", /does not have the year 2029/);
  assert.equal(holidayWarning(new Date(`${MONDAY}T02:00:00Z`), pricing), null);
});

test("touchesPeak looks at the whole time until the timeout", () => {
  assert.equal(touches(`${MONDAY}T00:58:00Z`, `${MONDAY}T00:59:59.999Z`), false);
  assert.equal(touches(`${MONDAY}T00:58:00Z`, `${MONDAY}T01:00:00Z`), true);
  assert.equal(touches(`${MONDAY}T03:59:00Z`, `${MONDAY}T04:10:00Z`), true);
  assert.equal(touches(`${MONDAY}T04:00:00Z`, `${MONDAY}T05:00:00Z`), false);
  assert.equal(touches("2026-12-27T23:59:00Z", `${MONDAY}T01:30:00Z`), true, "from a Sunday into a Monday");
  assert.equal(touches("2026-12-25T10:00:00Z", "2026-12-27T23:00:00Z"), false, "a whole weekend");
});

const usage = { promptTokens: 10_000, promptCacheHitTokens: 8000, completionTokens: 500 };

test("the example of METHODOLOGY.md: cost at peak price, spent at the price of the moment", () => {
  const night = new Date(`${MONDAY}T20:00:00Z`);
  const day = new Date(`${MONDAY}T02:00:00Z`);
  assert.deepEqual(callCost(pricing, "deepseek-flash", usage, day), {
    costNusd: 1_248_000,
    spentNusd: 1_248_000,
    isPeak: true,
  });
  assert.deepEqual(callCost(pricing, "deepseek-flash", usage, night), {
    costNusd: 1_248_000,
    spentNusd: 624_000,
    isPeak: false,
  });
});

test("a model without a price costs null and never 0", () => {
  const now = new Date(`${MONDAY}T02:00:00Z`);
  const request = { bodyBytes: 100, maxTokens: 10, timeoutMs: 1000 };
  for (const model of ["unknown", "constructor", "__proto__"]) {
    assert.equal(priceOf(pricing, model), null);
    assert.equal(callCost(pricing, model, usage, now), null);
    assert.equal(requestBound({ ...request, model }, pricing, now), null);
  }
});

test("a price can be a fraction of a nUSD, and the cost of a call is rounded up", () => {
  const price = { cacheHit: 0.0375, cacheMiss: 0.0375, output: 0.0001 };
  const tokens = (promptTokens: number, completionTokens = 0) =>
    costOf({ promptTokens, promptCacheHitTokens: 0, completionTokens }, price);
  assert.equal(tokens(2), 75);
  assert.equal(tokens(3), 113, "112.5");
  assert.equal(tokens(0, 1), 1, "0.1");
  assert.equal(tokens(0), 0);
  // 2.01 * 1,000,000 is 2009999.9999999998 in floating point.
  assert.equal(
    costOf({ promptTokens: 1, promptCacheHitTokens: 0, completionTokens: 0 }, { ...price, cacheMiss: 2.01 }),
    2010,
  );
});

test("prices with six decimals pass the schema and are counted exactly", (t) => {
  const rates = { cacheHit: 0.000007, cacheMiss: 0.000007, output: 1.000001 };
  const file = { usdPerMillionTokens: { m: { peak: rates, offPeak: rates } }, peakWindowsUtc: [] };
  const price = priceOf(loadPricing(join(folderWith(t, { "p.json": file }), "p.json")), "m")?.peak;
  assert.deepEqual(price, rates);
  const million = { promptTokens: 1_000_000, promptCacheHitTokens: 0, completionTokens: 1_000_000 };
  assert.equal(costOf(million, rates), 7000 + 1_000_001_000);
});

test("more cache hits than prompt tokens do not make a call cheaper than its prompt", () => {
  const price = { cacheHit: 1, cacheMiss: 2, output: 0 };
  assert.equal(costOf({ promptTokens: 10, promptCacheHitTokens: 20, completionTokens: 0 }, price), 10_000);
});

test("a cost that cannot be counted exactly is an error", () => {
  const price = { cacheHit: 1, cacheMiss: 1_000_000, output: 1 };
  const huge = { promptTokens: 1_000_000, promptCacheHitTokens: 0, completionTokens: 0 };
  assert.throws(() => costOf(huge, price), RangeError);
});

test("the bound of a request uses the peak price if the timeout reaches a peak window", () => {
  const request = { model: "deepseek-flash", bodyBytes: 1000, maxTokens: 500, timeoutMs: 60_000 };
  assert.equal(requestBound(request, pricing, new Date(`${MONDAY}T00:58:00Z`)), 450_000);
  assert.equal(requestBound(request, pricing, new Date(`${MONDAY}T00:59:30Z`)), 900_000);
});

test("the estimate counts every repeat at the peak price", () => {
  const request = { model: "deepseek-flash", bodyBytes: 1000, maxTokens: 500, timeoutMs: 60_000 };
  const at = new Date(`${MONDAY}T20:00:00Z`);
  const flash = { ...request, times: 9 };
  const other = { ...request, model: "other", times: 1 };
  assert.deepEqual(estimateRun([flash, { ...flash, times: 1 }], pricing, { maxCostNusd: 1, at }), {
    boundNusd: 9_000_000,
    unpricedModels: [],
    warnings: [],
  });
  const unknown = estimateRun([flash, other], pricing, { maxCostNusd: null, at: new Date("2029-01-01T00:00:00Z") });
  assert.equal(unknown.boundNusd, null);
  assert.deepEqual(unknown.unpricedModels, ["other"]);
  assert.equal(unknown.warnings.length, 1);
  assert.throws(() => estimateRun([other], pricing, { maxCostNusd: 1, at }), /Without a price: other/);
});

test("a price list that cannot be right is refused", (t) => {
  const rates = { cacheHit: 1, cacheMiss: 2, output: 3 };
  const load = (price: object, windows: object[] = []) => {
    const file = { usdPerMillionTokens: { m: { peak: rates, offPeak: rates, ...price } }, peakWindowsUtc: windows };
    return loadPricing(join(folderWith(t, { "p.json": file }), "p.json"));
  };
  load({}, [{ start: "22:00", end: "24:00" }]);
  assert.throws(() => load({ offPeak: { ...rates, output: 4 } }), /must not be lower than the off-peak price/);
  assert.throws(() => load({ peak: { ...rates, cacheHit: 3 } }), /must not cost more than a miss/);
  assert.throws(() => load({ peak: { ...rates, output: -1 } }), /output/);
  assert.throws(() => load({ peak: { ...rates, output: 3.0000001 } }), /output/);
  assert.throws(() => load({}, [{ start: "10:00", end: "06:00" }]), /start must be before the end/);
  assert.throws(() => load({}, [{ start: "10:00", end: "10:00" }]), /start must be before the end/);
  const holidays = folderWith(t, { "h.json": { years: { "2027": [{ first: "2026-12-31", last: "2027-01-03" }] } } });
  assert.throws(() => loadPricing(undefined, join(holidays, "h.json")), /under its own year/);
});
