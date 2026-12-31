import test from "node:test";
import assert from "node:assert/strict";
import { buildGlobalSnapshot, type GlobalRosterEntry, type YahooTimeseriesResponse } from "../scripts/ingest-global.ts";
import { selectCoverageCandidates } from "../scripts/ingest-edgar.ts";
import { completedDailyCloses, selectQuoteSession } from "../scripts/sync-prices.ts";
import { DEFAULT_USD_PER_UNIT, detectReportingCurrency, getUsdConversionRate } from "../src/lib/fx-rates.ts";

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
