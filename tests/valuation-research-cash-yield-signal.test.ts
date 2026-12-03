import assert from "node:assert/strict";
import test from "node:test";
import { centerAndPrice, normalizedCashYield } from "../scripts/valuation-research-cash-yield-signal.ts";

const evidence = Object.fromEntries(["revenue", "operatingCashFlow", "capex", "sbc"].map((key) => [key, [{}]]));
const year = (fiscalYear: string, periodEndDate: string, operatingCashFlow: number) => ({
  fiscalYear, periodEndDate, revenue: 100, operatingCashFlow, capex: 10, sbc: 5, buybacks: 0, dilutedShares: 1, evidence,
});

test("cash yield uses observed median annual margin and latest revenue against equity cap", () => {
  const rows = [year("FY17", "2017-12-31", 35), year("FY18", "2018-12-31", 45), year("FY19", "2019-12-31", 55),
    { ...year("TTM", "2020-03-31", 60), revenue: 120 }];
  assert.equal(normalizedCashYield(rows, 1_200_000_000), 0.03);
  assert.equal(normalizedCashYield([{ ...rows[0], evidence: { ...evidence, sbc: [] } }, ...rows.slice(1)], 1_200_000_000), null);
  assert.equal(normalizedCashYield([{ ...rows[0], periodEndDate: "2016-12-31" }, ...rows.slice(1)], 1_200_000_000), null);
  assert.equal(normalizedCashYield(rows, 0), null);
});

test("cash yield clips weighted tails, centers by market cap, and preserves missing entries", () => {
  const rows = [0.01, 0.03, 0.05, 0.5, null].map((cashYield, i) => ({ issuerId: String(i), securityId: String(i),
    ticker: String(i), formationClose: 100, marketCap: i === 4 ? 10 : 25, cashYield }));
  const result = centerAndPrice(rows)[1];
  assert.equal(result.signalIssuerCount, 4);
  assert.equal(result.signalMarketCap, 100);
  assert.equal(result.formationMarketCap, 110);
  assert.equal(result.winsorLow, 0.01);
  assert.equal(result.winsorHigh, 0.5);
  assert.ok(Math.abs(result.centerYield! - 0.1475) < 1e-12);
  assert.ok(Math.abs(result.estimates.slice(0, 4).reduce((sum, row) => sum + 25 * row!.centeredYield, 0)) < 1e-12);
  assert.ok(Math.abs(result.estimates[0]!.anchor4 - 100 * 1.04 ** 5 * Math.exp(0.25 * 5 * (0.01 - 0.1475))) < 1e-12);
  assert.equal(result.estimates[4], null);
  const outlier = [...rows.slice(0, 3), { ...rows[3], marketCap: 1 }, rows[4]];
  assert.equal(centerAndPrice(outlier)[1].winsorHigh, 0.05);
});
