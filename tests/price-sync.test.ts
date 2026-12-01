import assert from "node:assert/strict";
import { test } from "node:test";
import { closeAtPeriodEnd, completedDailyCloses } from "../scripts/sync-prices.ts";

const seconds = (iso: string) => Date.parse(iso) / 1000;

test("only uses completed trading sessions and matches fiscal dates without looking ahead", () => {
  const chart = {
    meta: {
      currency: "USD",
      instrumentType: "EQUITY",
      exchangeTimezoneName: "America/New_York",
      currentTradingPeriod: { regular: {
        start: seconds("2026-11-27T14:30:00Z"),
        end: seconds("2026-11-27T18:00:00Z"), // Day after Thanksgiving closes early.
      } },
    },
    timestamp: ["2026-11-24", "2026-11-25", "2026-11-27"].map((date) => seconds(`${date}T14:30:00Z`)),
    indicators: { quote: [{ close: [102, 103, 108.126], volume: [1200, 0, 2000] }] },
  };

  const intraday = completedDailyCloses(chart, seconds("2026-11-27T17:00:00Z"));
  assert.deepEqual(intraday.at(-1), { date: "2026-11-25", price: 103, volume: 0 });
  const afterClose = completedDailyCloses(chart, seconds("2026-11-27T18:05:00Z"));
  assert.deepEqual(afterClose.at(-1), { date: "2026-11-27", price: 108.13, volume: 2000 });
  assert.equal(closeAtPeriodEnd(afterClose, "2026-11-26"), 103);
  assert.equal(closeAtPeriodEnd(afterClose, "2026-11-28"), 108.13);
  assert.equal(closeAtPeriodEnd(afterClose, "2026-11-23"), undefined);
  assert.equal(closeAtPeriodEnd(afterClose, "2026-12-05"), undefined);
});

test("retains historical closes when today's regular session cannot be verified", () => {
  const chart = {
    meta: { currency: "USD", instrumentType: "EQUITY", exchangeTimezoneName: "America/New_York" },
    timestamp: ["2026-11-23", "2026-11-24", "2026-11-25"].map((date) => seconds(`${date}T14:30:00Z`)),
    indicators: { quote: [{ close: [0.004, 12.123, 15] }] },
  };
  const now = seconds("2026-11-25T22:00:00Z");
  const validHistory = [{ date: "2026-11-24", price: 12.12 }];
  assert.deepEqual(completedDailyCloses(chart, now), validHistory);
  assert.deepEqual(completedDailyCloses({ ...chart, meta: {
    ...chart.meta,
    currentTradingPeriod: { regular: { start: seconds("2026-11-25T14:30:00Z"), end: NaN } },
  } }, now), validHistory);
});
