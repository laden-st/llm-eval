import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate, setTimeout } from "node:timers/promises";

import { createBudget, loadPricing, requestBound } from "../src/index.ts";
import type { Reservation } from "../src/index.ts";

test("50 parallel reservations never exceed the cap", async () => {
  const cap = 1000;
  const budget = createBudget(cap);
  let highest = 0;
  let granted = 0;
  const worker = async (index: number) => {
    const reservation = await budget.reserve(() => 100);
    highest = Math.max(highest, budget.spentNusd() + budget.reservedNusd());
    if (reservation === null) return;
    granted += 1;
    await setTimeout(index % 5);
    if (index % 7 === 0) reservation.settleUnknown();
    else reservation.settle(30);
    highest = Math.max(highest, budget.spentNusd() + budget.reservedNusd());
  };
  await Promise.all(Array.from({ length: 50 }, (_, index) => worker(index)));
  assert.ok(highest <= cap, `${highest} is above the cap`);
  assert.ok(granted > 10, "settled requests made room for others");
  assert.ok(granted < 50, "the cap stopped some of them");
  assert.equal(budget.reservedNusd(), 0);
  assert.ok(budget.spentNusd() <= cap);
});

test("a reservation that fits only after another one settles is granted then", async () => {
  const budget = createBudget(100);
  const first = await budget.reserve(() => 80);
  const answers: (Reservation | null)[] = [];
  const waiting = budget.reserve(() => 50).then((reservation) => answers.push(reservation));
  await setImmediate();
  assert.equal(answers.length, 0, "it waits");
  first?.settle(50);
  await waiting;
  assert.equal(answers[0]?.boundNusd, 50);
  assert.equal(budget.spentNusd(), 50);
  assert.equal(budget.reservedNusd(), 50, "exactly at the cap is allowed");
});

test("without a running request, one that does not fit is refused at once", async () => {
  const budget = createBudget(100);
  assert.equal(await budget.reserve(() => 101), null);
  (await budget.reserve(() => 100))?.settle(60);
  assert.equal(await budget.reserve(() => 41), null);
  assert.ok(await budget.reserve(() => 40));
});

test("all that wait are refused when the last request leaves no room", async () => {
  const budget = createBudget(100);
  const first = await budget.reserve(() => 100);
  const waiting = Promise.all([budget.reserve(() => 60), budget.reserve(() => 20), budget.reserve(() => 30)]);
  first?.settleUnknown();
  assert.deepEqual(await waiting, [null, null, null]);
});

test("the bound is computed again after waiting, because the peak can have begun", async () => {
  const pricing = loadPricing();
  const request = { model: "deepseek-flash", bodyBytes: 1000, maxTokens: 500, timeoutMs: 1000 };
  let now = new Date("2026-12-28T00:58:00Z");
  const bound = () => requestBound(request, pricing, now) ?? Number.NaN;
  assert.equal(bound(), 450_000, "off-peak");

  const budget = createBudget(1_000_000);
  const first = await budget.reserve(() => 600_000);
  const second = budget.reserve(bound);
  now = new Date("2026-12-28T01:00:30Z");
  first?.settle(200_000);
  // At the old price it would have fitted: 200,000 + 450,000.
  assert.equal(await second, null, "900,000 at peak do not fit next to 200,000");
});

test("a wrong bound of one that waits is its own error", async () => {
  const budget = createBudget(100);
  const first = await budget.reserve(() => 90);
  let bound = 80;
  const broken = assert.rejects(
    budget.reserve(() => bound),
    RangeError,
  );
  const other = budget.reserve(() => 50);
  bound = Number.NaN;
  first?.settle(10);
  await broken;
  assert.equal((await other)?.boundNusd, 50);
});

test("a small one does not wait for a large one, and the large one is refused in the end", async () => {
  const budget = createBudget(100);
  const first = await budget.reserve(() => 90);
  const large = budget.reserve(() => 80);
  const small = budget.reserve(() => 20);
  first?.settle(50);
  (await small)?.settle(20);
  assert.equal(await large, null);
});

test("a request that cost more than its bound counts in full", async () => {
  const budget = createBudget(100);
  (await budget.reserve(() => 10))?.settle(95);
  assert.equal(budget.spentNusd(), 95);
  assert.equal(await budget.reserve(() => 10), null);
});

test("without a cap everything is granted and counted", async () => {
  const budget = createBudget(null);
  (await budget.reserve(() => 1_000_000))?.settle(3);
  assert.equal(budget.spentNusd(), 3);
});

test("a sum that cannot be counted exactly is an error without a cap, and does not fit below one", async () => {
  const most = Number.MAX_SAFE_INTEGER;
  const counting = createBudget(null);
  (await counting.reserve(() => most))?.settle(most);
  await assert.rejects(
    counting.reserve(() => 1),
    RangeError,
  );
  assert.equal(counting.reservedNusd(), 0);
  const capped = createBudget(most);
  (await capped.reserve(() => most))?.settle(most);
  assert.equal(await capped.reserve(() => 1), null);
});

test("what is not an amount, and a second settlement, are errors", async () => {
  const budget = createBudget(100);
  await assert.rejects(
    budget.reserve(() => Number.NaN),
    RangeError,
  );
  await assert.rejects(
    budget.reserve(() => -1),
    RangeError,
  );
  assert.throws(() => createBudget(0.5), RangeError);
  const reservation = await budget.reserve(() => 10);
  assert.throws(() => reservation?.settle(Number.NaN), RangeError);
  reservation?.settle(5);
  assert.throws(() => reservation?.settle(5), /already settled/);
  assert.equal(budget.spentNusd(), 5);
  assert.equal(budget.reservedNusd(), 0);
});
