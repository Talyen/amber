import test from "node:test";
import assert from "node:assert/strict";
import { buildGlobalSnapshot, type GlobalRosterEntry, type YahooTimeseriesResponse } from "../scripts/ingest-global.ts";
import { selectCoverageCandidates } from "../scripts/ingest-edgar.ts";
import { completedDailyCloses, selectQuoteSession } from "../scripts/sync-prices.ts";
import { DEFAULT_USD_PER_UNIT, detectReportingCurrency, getUsdConversionRate } from "../src/lib/fx-rates.ts";
import { verifiedOutstandingListedMillions } from "../src/data/listed-share-basis.ts";

const lvmhEntry: GlobalRosterEntry = {
  ticker: "MC.PA",
  name: "LVMH",
  exchange: "EPA",
  country: "France",
  sector: "Consumer & Retail",
};

function yahooSeries(type: string, currency: string, values: Array<[string, number]>) {
  return {
    meta: { type: [type], symbol: ["MC.PA"] },
    [type]: values.map(([asOfDate, raw]) => ({
      asOfDate,
      currencyCode: currency,
      reportedValue: { raw },
    })),
  };
}

test("buildGlobalSnapshot normalizes EUR financials to USD millions with honest non-SEC metadata", () => {
  const response: YahooTimeseriesResponse = {
    timeseries: {
      result: [
        yahooSeries("annualOperatingRevenue", "EUR", [
          ["2023-12-31", 86_153_000_000],
          ["2024-12-31", 84_683_000_000],
          ["2025-12-31", 80_810_000_000],
        ]),
        yahooSeries("annualOperatingCashFlow", "EUR", [
          ["2023-12-31", 18_400_000_000],
          ["2024-12-31", 18_924_000_000],
          ["2025-12-31", 18_880_000_000],
        ]),
        yahooSeries("annualCapitalExpenditure", "EUR", [
          ["2023-12-31", -7_478_000_000],
          ["2024-12-31", -5_530_000_000],
          ["2025-12-31", -4_670_000_000],
        ]),
        yahooSeries("annualNetIncome", "EUR", [
          ["2023-12-31", 15_174_000_000],
          ["2024-12-31", 12_550_000_000],
          ["2025-12-31", 10_880_000_000],
        ]),
        yahooSeries("annualOrdinarySharesNumber", "EUR", [
          ["2023-12-31", 500_000_000],
          ["2024-12-31", 498_000_000],
          ["2025-12-31", 496_400_000],
        ]),
        yahooSeries("annualCashAndCashEquivalents", "EUR", [
          ["2025-12-31", 8_790_000_000],
        ]),
        yahooSeries("annualTotalDebt", "EUR", [
          ["2025-12-31", 36_730_000_000],
        ]),
      ],
    },
  };

  const fx = { ...DEFAULT_USD_PER_UNIT, EUR: 1.1 };
  const snapshot = buildGlobalSnapshot(lvmhEntry, response, fx);
  assert.ok(snapshot);
  assert.equal(snapshot.ticker, "MC.PA");
  assert.equal(snapshot.cik, "");
  assert.equal(snapshot.exchange, "EPA");
  assert.equal(snapshot.lastFiling.type, "Annual");
  assert.equal(snapshot.lastFiling.periodEnd, "2025-12-31");
  assert.equal(snapshot.filingDiffs.length, 0);
  assert.equal(snapshot.annuals.length, 3);
  assert.equal(snapshot.annuals[2].revenue, Math.round(80_810 * 1.1));
  assert.equal(snapshot.annuals[2].capex, Math.round(4_670 * 1.1));
  assert.equal(snapshot.annuals[2].dilutedShares, 496.4);
  assert.equal(snapshot.marketCapShares, 496.4);
  assert.equal(snapshot.cashAndEquiv, Math.round(8_790 * 1.1));
  assert.equal(snapshot.totalDebt, Math.round(36_730 * 1.1));
});

test("detectReportingCurrency picks majority recent currency over stray historical USD facts", () => {
  const facts = {
    facts: {
      "ifrs-full": {
        Revenue: {
          units: {
            USD: [{ form: "20-F", end: "2018-12-31" }],
            EUR: [
              { form: "20-F", end: "2023-12-31" },
              { form: "20-F", end: "2024-12-31" },
              { form: "20-F", end: "2025-12-31" },
            ],
          },
        },
      },
    },
  };
  assert.equal(detectReportingCurrency(facts, ["Revenue"]), "EUR");
  assert.ok(Math.abs(getUsdConversionRate("GBp", { GBP: 1.3 }) - 0.013) < 1e-9);
});

test("selectCoverageCandidates normalizes BRK-B to BRK.B and allows priority mega-cap financials", () => {
  const selected = selectCoverageCandidates([
    [1067983, "BERKSHIRE HATHAWAY INC", "BRK-B", "NYSE"],
    [831001, "CITIGROUP INC", "C", "NYSE"],
    [9999999, "Example Small Bank", "SMBK", "NYSE"],
  ], 5, []);

  assert.deepEqual(selected.map((c) => c.ticker), ["BRK.B", "C"]);
});

test("completedDailyCloses converts non-USD quotes when fxRates are provided and selectQuoteSession tolerates non-US holidays", () => {
  const seconds = (iso: string) => Math.floor(Date.parse(iso) / 1000);
  const ukChart = {
    meta: {
      currency: "GBp",
      instrumentType: "EQUITY",
      exchangeTimezoneName: "Europe/London",
      currentTradingPeriod: {
        regular: { start: seconds("2026-12-29T08:00:00Z"), end: seconds("2026-12-29T16:30:00Z") },
      },
    },
    timestamp: [seconds("2026-12-28T16:30:00Z"), seconds("2026-12-29T16:30:00Z")],
    indicators: { quote: [{ close: [1000, 1020] }] },
  };
  const now = seconds("2026-12-29T22:00:00Z");
  assert.deepEqual(completedDailyCloses(ukChart, now), []);
  const converted = completedDailyCloses(ukChart, now, new Map(), { GBP: 1.25 });
  assert.deepEqual(converted, [
    { date: "2026-12-28", price: 12.5 },
    { date: "2026-12-29", price: 12.75 },
  ]);

  const saudi = {
    ticker: "2222.SR",
    cik: "",
    name: "Saudi Aramco",
    exchange: "TADAWUL",
    sector: "Energy & Utilities",
    tagline: "Saudi Arabia issuer",
    price: 7,
    marketCap: 1700000,
    marketCapShares: 242000,
    cashAndEquiv: 60000,
    totalDebt: 90000,
    lastFiling: { type: "Annual" as const, date: "2025-12-31", periodEnd: "2025-12-31", accessionNumber: "" },
    annuals: [{
      fiscalYear: "FY25",
      periodEndDate: "2025-12-31",
      revenue: 400000,
      operatingCashFlow: 130000,
      capex: 50000,
      sbc: 0,
      buybacks: 0,
      dilutedShares: 242000,
    }],
    defaultDcf: { wacc: 10, terminalMultiple: 15, targetFcfMargin: 20, sbcDragPct: 0 },
    filingDiffs: [],
  };
  const session = selectQuoteSession(
    [{ company: saudi, closes: [{ date: "2026-12-24", price: 7.05 }] }],
    1,
    Date.parse("2026-12-28T22:00:00Z"),
  );
  assert.ok(session);
  assert.equal(session.refreshed.length, 1);
  assert.equal(session.refreshed[0].last.price, 7.05);
});

test("BRK.B combined Class A+B share basis, Keyence 6861.T 5:1 split, and ADR fallback ratios apply cleanly", () => {
  const brkShares = verifiedOutstandingListedMillions("BRK.B", "0001067983", "2026-12-30", "2026-09-30");
  assert.ok(brkShares !== undefined && Math.abs(brkShares - 2124.519594) < 1e-4);

  const keyenceEntry: GlobalRosterEntry = {
    ticker: "6861.T", name: "Keyence", exchange: "TSE", country: "Japan", sector: "Industrials & Materials",
  };
  const keyence = buildGlobalSnapshot(keyenceEntry, {
    timeseries: { result: [
      yahooSeries("annualOperatingRevenue", "JPY", [["2025-03-31", 1_000_000_000_000], ["2026-03-31", 1_100_000_000_000]]),
      yahooSeries("annualOperatingCashFlow", "JPY", [["2025-03-31", 400_000_000_000], ["2026-03-31", 450_000_000_000]]),
      yahooSeries("annualOrdinarySharesNumber", "JPY", [["2025-03-31", 242_500_000], ["2026-03-31", 242_500_000]]),
    ] },
  });
  assert.ok(keyence);
  assert.equal(keyence.marketCapShares, 1212.5);
  assert.equal(keyence.annuals[0].dilutedShares, 1212.5);

  // Counts Yahoo has already restated keep their basis, and only pre-split periods are converted.
  const brookfield = buildGlobalSnapshot({
    ticker: "BN", name: "Brookfield Corporation", exchange: "NYSE", country: "Canada", sector: "Industrials & Materials",
  }, {
    timeseries: { result: [
      yahooSeries("annualOperatingRevenue", "USD", [["2023-12-31", 95e9], ["2024-12-31", 86e9], ["2025-12-31", 80e9]]),
      yahooSeries("annualOperatingCashFlow", "USD", [["2023-12-31", 6e9], ["2024-12-31", 7e9], ["2025-12-31", 8e9]]),
      yahooSeries("annualOrdinarySharesNumber", "USD", [["2023-12-31", 2_284_500_000], ["2024-12-31", 1_506_600_000], ["2025-12-31", 2_244_700_000]]),
    ] },
  });
  assert.deepEqual(brookfield?.annuals.map(row => row.dilutedShares), [2284.5, 2259.9, 2244.7]);

  const tmEntry: GlobalRosterEntry = {
    ticker: "TM",
    name: "Toyota",
    exchange: "NYSE",
    country: "Japan",
    sector: "Consumer & Retail",
  };
  const tmResp: YahooTimeseriesResponse = {
    timeseries: {
      result: [
        yahooSeries("annualOperatingRevenue", "JPY", [
          ["2025-03-31", 45_000_000_000_000],
          ["2026-03-31", 48_000_000_000_000],
        ]),
        yahooSeries("annualOperatingCashFlow", "JPY", [
          ["2025-03-31", 4_200_000_000_000],
          ["2026-03-31", 4_500_000_000_000],
        ]),
        yahooSeries("annualOrdinarySharesNumber", "JPY", [
          ["2025-03-31", 13_400_000_000],
          ["2026-03-31", 13_030_000_000],
        ]),
      ],
    },
  };
  const tmSnap = buildGlobalSnapshot(tmEntry, tmResp, { ...DEFAULT_USD_PER_UNIT, JPY: 0.0065 });
  assert.ok(tmSnap);
  assert.equal(tmSnap.marketCapShares, 1303);
  assert.equal(buildGlobalSnapshot({ ...tmEntry, ticker: "TAK", name: "Takeda" }, tmResp)?.marketCapShares, 26060);
});
