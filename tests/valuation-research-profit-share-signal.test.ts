import assert from "node:assert/strict";
import test from "node:test";
import { centerAndPrice, profitSignal } from "../scripts/valuation-research-profit-share-signal.ts";
import type { AnnualFinancials } from "../src/lib/finance.ts";

const annual = (year: number, income: number, shares: number, revenue = 1000) => ({
  fiscalYear: `FY${year}`, periodEndDate: `${year}-12-31`, revenue, operatingIncome: income, dilutedShares: shares,
}) as unknown as AnnualFinancials;

test("uses the same formation shares at both endpoints and bounds historical profit growth", () => {
  const rows = [annual(2017, 100, 100), annual(2018, 200, 50), annual(2019, 400, 25)];
  const result = profitSignal(rows);
  assert.equal(result.firstProfitPerFormationShare, 4);
  assert.equal(result.lastProfitPerFormationShare, 16);
  assert.equal(result.boundedLogAnnualGrowth, 0.1);
  const changedHistoryShares = rows.map((row, index) => index < 2 ? { ...row, dilutedShares: row.dilutedShares * 20 } : row);
  assert.equal(profitSignal(changedHistoryShares).boundedLogAnnualGrowth, result.boundedLogAnnualGrowth);
  const floor = profitSignal([annual(2017, 0.001, 10), annual(2018, 10, 10), annual(2019, 10, 10)]);
  assert.ok(Math.abs(floor.boundedLogAnnualGrowth!) < 1e-12);
});

test("withholds missing, nonpositive, or nonconsecutive input without changing the roster", () => {
  assert.equal(profitSignal([annual(2018, 100, 20), annual(2019, 100, 20)]).reason, "missing-three-fiscal-years");
  assert.equal(profitSignal([annual(2017, 100, 20), annual(2018, -1, 20), annual(2019, 100, 20)]).reason,
    "missing-positive-fiscal-profit-or-revenue");
  assert.equal(profitSignal([annual(2017, 100, 20), annual(2018, 100, 20), annual(2020, 100, 20)]).reason,
    "nonconsecutive-fiscal-periods");
  const base = { ticker: "T", firstProfitPerFormationShare: 1, lastProfitPerFormationShare: 1, fiscalYears: [], reason: "available" };
  const rows = [
    { ...base, issuerId: "1", securityId: "a", formationClose: 10, marketCap: 75, boundedLogAnnualGrowth: 0.1 },
    { ...base, issuerId: "2", securityId: "b", formationClose: 10, marketCap: 25, boundedLogAnnualGrowth: -0.1 },
    { ...base, issuerId: "3", securityId: "c", formationClose: 10, marketCap: 100, boundedLogAnnualGrowth: null },
  ];
  const [result] = centerAndPrice(rows);
  assert.ok(Math.abs(result.centerLogAnnualGrowth! - 0.05) < 1e-12);
  assert.equal(result.signalIssuerCount, 2);
  assert.equal(result.signalMarketCap / result.formationMarketCap, 0.5);
  assert.equal(result.estimates.length, 3);
  assert.equal(result.estimates[2], null);
  assert.ok(Math.abs((result.estimates[0]!.centeredLogAnnualGrowth * 75 + result.estimates[1]!.centeredLogAnnualGrowth * 25) / 100) < 1e-12);
});
