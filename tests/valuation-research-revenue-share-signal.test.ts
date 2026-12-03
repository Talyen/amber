import assert from "node:assert/strict";
import test from "node:test";
import type { FiveYearScenarioResult } from "../src/lib/finance.ts";
import { centerAndPrice, revenueShareForecast } from "../scripts/valuation-research-revenue-share-signal.ts";

test("revenue per share uses projected shares and extends the terminal growth", () => {
  const projection = { terminalGrowthPct: 2, annualForecasts: [
    { year: 3, revenueBase: 144, dilutedShares: 8 },
    { year: 5, revenueBase: 200, dilutedShares: 10 },
  ] } as FiveYearScenarioResult;
  const result = revenueShareForecast(100, projection);
  assert.equal(result.base, 10);
  assert.equal(result.forecast[3], 18);
  assert.equal(result.forecast[5], 20);
  assert.equal(result.forecast[7], 20 * 1.02 ** 2);
  assert.ok(Math.abs(result.growth[5]! - Math.log(2) / 5) < 1e-12);
  assert.deepEqual(revenueShareForecast(100, null).forecast, { 3: null, 5: null, 7: null });
});

test("capital-weighted centering preserves common anchor and exposes missing coverage", () => {
  const rows = [
    { issuerId: "1", securityId: "a", ticker: "A", formationClose: 100, marketCap: 30,
      baseRevenuePerShare: 10, forecastRevenuePerShare: { 3: 10, 5: 10, 7: 10 }, logAnnualGrowth: { 3: 0.10, 5: 0.10, 7: 0.10 } },
    { issuerId: "2", securityId: "b", ticker: "B", formationClose: 100, marketCap: 10,
      baseRevenuePerShare: 10, forecastRevenuePerShare: { 3: 10, 5: 10, 7: 10 }, logAnnualGrowth: { 3: 0.02, 5: 0.02, 7: 0.02 } },
    { issuerId: "3", securityId: "c", ticker: "C", formationClose: 100, marketCap: 10,
      baseRevenuePerShare: null, forecastRevenuePerShare: { 3: null, 5: null, 7: null }, logAnnualGrowth: { 3: null, 5: null, 7: null } },
  ];
  const y5 = centerAndPrice(rows)[1];
  assert.equal(y5.signalIssuerCount, 2);
  assert.equal(y5.signalMarketCap, 40);
  assert.equal(y5.formationMarketCap, 50);
  assert.ok(Math.abs(y5.centerLogAnnualGrowth! - 0.08) < 1e-12);
  assert.ok(Math.abs(30 * y5.estimates[0]!.centeredLogAnnualGrowth + 10 * y5.estimates[1]!.centeredLogAnnualGrowth) < 1e-12);
  assert.ok(Math.abs(y5.estimates[0]!.anchor4 - 100 * 1.04 ** 5 * Math.exp(0.5 * 5 * 0.02)) < 1e-10);
  assert.equal(y5.estimates[2], null);
});
