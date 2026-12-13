import { getPublishedBankValuation } from "../src/lib/bank-valuation/published.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { annualGrowth, fiscalTrends, financialSummary } from "../src/lib/financial-trends.ts";
import { largestEffect, valuationRange } from "../src/lib/valuation-explanation.ts";
import { companyValuationEvidence } from "../src/lib/valuation-evidence.ts";
import { officialValuation } from "../src/lib/official-valuation.ts";
import { getRefreshedOperatingCompanyShadowLookup } from "../src/lib/operating-valuation/company-shadow.ts";

const row = {
  revenue: 200, operatingCashFlow: 45, capex: 5, sbc: 10, buybacks: 0, dilutedShares: 10,
  operatingIncome: 20, netIncome: 10, stockholdersEquity: 90, cashAndEquiv: 20, totalDebt: 30,
};
const history = ["FY20", "FY2021", "FY23", "FY24", "FY25", "TTM"].map((fiscalYear, i) =>
  ({ ...row, fiscalYear, revenue: i === 1 ? 100 : 200 }));

test("fiscal growth uses four intervals across five years and leaves gaps visible", () => {
  const points = fiscalTrends(history);
  assert.deepEqual(points.map(p => p.revenue), [100, null, 200, 200, 200]);
  assert.equal(points[2].eps, 1);
  assert.equal(points[2].fcf, 4);
  assert.equal(points[2].trueMargin, 15);
  const summary = financialSummary(history, "NVDA", false);
  assert.equal(summary.salesGrowth, 18.9);
  assert.equal(summary.roic, 15.8);
  assert.equal(financialSummary(history, "ZION", true).roic, null);
  assert.equal(financialSummary([{ ...history[0], totalDebt: 0, stockholdersEquity: 65 }], "ABC", false).roic, null);
});

test("losses and absent inputs do not generate misleading growth", () => {
  for (const series of [[0, 1], [-1, 2], [1, -1], [1], [null, 5]]) assert.equal(annualGrowth(series), null);
  assert.equal(fiscalTrends([{ ...history[0], dilutedShares: 0 }])[0].eps, null);
  assert.equal(fiscalTrends([{ ...history[0], netIncome: null }])[0].eps, null);
});

test("sensitivity brackets the published estimate without mutating the inputs", () => {
  const lookup = getRefreshedOperatingCompanyShadowLookup();
  for (const value of [officialValuation("TSM", "1046179", lookup("TSM", "1046179")), getPublishedBankValuation("ZION", "109380")!]) {
    assert.ok(value.status === "valued");
    const original = structuredClone(value);
    const range = valuationRange(value);
    assert.ok(range && range.low <= value.fairValue && value.fairValue <= range.high);
    if (!value.bank) {
      assert.equal(range.low, value.fiveYearTarget / (1 + (value.hurdleRate + .02)) ** 5);
      const effects = companyValuationEvidence("TSM", "1046179", value).valuationSensitivity!.effects;
      const copy = structuredClone(effects);
      assert.equal(Math.abs(largestEffect(effects)!.changeUsdPerShare), Math.max(...effects.map(e => Math.abs(e.changeUsdPerShare))));
      assert.deepEqual(effects, copy);
    }
    assert.deepEqual(value, original);
  }
});
