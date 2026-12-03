import assert from "node:assert/strict";
import { test } from "node:test";
import { PILOT_TICKERS } from "../src/data/pilot-tickers.ts";
import { closeAtPeriodEnd, completedDailyCloses, quoteShareBasis, usePriorMarketCapForQuote } from "../scripts/sync-prices.ts";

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
  assert.deepEqual(completedDailyCloses({ ...chart, meta: {
    ...chart.meta,
    currentTradingPeriod: { regular: {
      start: seconds("2026-11-24T14:30:00Z"),
      end: seconds("2026-11-24T21:00:00Z"),
    } },
  } }, seconds("2026-11-25T20:00:00Z")), validHistory);
});

test("keeps today's close after Yahoo rolls currentTradingPeriod to the next session", () => {
  const chart = {
    meta: {
      currency: "USD",
      instrumentType: "EQUITY",
      exchangeTimezoneName: "America/New_York",
      currentTradingPeriod: { regular: {
        start: seconds("2026-12-02T14:30:00Z"),
        end: seconds("2026-12-02T21:00:00Z"),
      } },
    },
    timestamp: ["2026-11-30", "2026-12-01"].map((date) => seconds(`${date}T14:30:00Z`)),
    indicators: { quote: [{ close: [349.08, 351.19], volume: [41000000, 38431177] }] },
  };

  // 20:13 EST on 2026-12-01 (01:13 UTC on 2026-12-02): post-market ended and Yahoo rolled to Dec 2.
  const eveningAfterRollover = completedDailyCloses(chart, seconds("2026-12-02T01:13:00Z"));
  assert.deepEqual(eveningAfterRollover.at(-1), { date: "2026-12-01", price: 351.19, volume: 38431177 });

  // Intraday on 2026-12-02 still excludes the in-progress Dec 2 bar.
  const nextDayIntraday = completedDailyCloses({
    ...chart,
    timestamp: ["2026-11-30", "2026-12-01", "2026-12-02"].map((date) => seconds(`${date}T14:30:00Z`)),
    indicators: { quote: [{ close: [349.08, 351.19, 355.0], volume: [41000000, 38431177, 1000000] }] },
  }, seconds("2026-12-02T15:00:00Z"));
  assert.deepEqual(nextDayIntraday.at(-1), { date: "2026-12-01", price: 351.19, volume: 38431177 });
});

test("uses verified listed outstanding shares for a quote without overriding newer reported shares", () => {
  const company = {
    ...PILOT_TICKERS[0],
    ticker: "GSK",
    cik: "0001131399",
    annuals: [{ ...PILOT_TICKERS[0].annuals[0], periodEndDate: "2025-12-31", dilutedShares: 4117 }],
  };
  const verified = quoteShareBasis(company, "2026-12-02");
  assert.equal(verified.verified, true);
  assert.ok(Math.abs(verified.shares - 2033.725533) < 0.001);
  const fallback = { ...company, edgarFallback: true as const };
  assert.equal(usePriorMarketCapForQuote(fallback, "2026-12-02"), false);
  assert.equal(usePriorMarketCapForQuote({ ...fallback, cik: "0000000001" }, "2026-12-02"), true);

  const newer = { ...company, marketCapShares: 2050, marketCapSharesAsOf: "2026-12-03" };
  assert.deepEqual(quoteShareBasis(newer, "2026-12-04"), { shares: 2050, verified: false });
  assert.deepEqual(quoteShareBasis({ ...company, cik: "0000000001" }, "2026-12-02"), {
    shares: 4117, verified: false,
  });
  assert.equal(quoteShareBasis(company, "2026-11-29").verified, false);
});

test("uses the actual filing date of outstanding shares when adjusting splits", () => {
  const company = {
    ...PILOT_TICKERS[0],
    ticker: "SNDK",
    cik: "0002023554",
    marketCapShares: 1200,
    marketCapSharesAsOf: "2026-11-23",
    annuals: [{ ...PILOT_TICKERS[0].annuals[0], periodEndDate: "2026-10-02", dilutedShares: 154 }],
  };
  assert.equal(quoteShareBasis(company, "2026-12-02").shares, 1200);
  assert.equal(quoteShareBasis({ ...company, marketCapShares: 150, marketCapSharesAsOf: "2026-10-02" },
    "2026-12-02").shares, 1200);
});

test("a retained Sandisk cap uses outstanding shares across its split", () => {
  const company = {
    ...PILOT_TICKERS[0], ticker: "SNDK", cik: "0002023554", edgarFallback: true as const,
    price: 90.07, priceAsOf: "2026-12-02", marketCap: 102528, marketCapShares: undefined,
    annuals: [{ ...PILOT_TICKERS[0].annuals[0], fiscalYear: "TTM", dilutedShares: 1232 }],
  };
  assert.equal(quoteShareBasis(company, "2026-12-03").shares, 102528 / 90.07);
  const beforeSplit = { ...company, price: 800, marketCap: 112000, priceAsOf: "2026-11-10" };
  assert.equal(quoteShareBasis(beforeSplit, "2026-12-03").shares, 1120);
});
