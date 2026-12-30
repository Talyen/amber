import assert from "node:assert/strict";
import { test } from "node:test";
import { purchasedGrowth, type FormationCompany } from "../src/lib/operating-valuation/valuation-research-operating-price.ts";

const company = (proFormaLogGrowth?: number, logShareGrowth = 0): FormationCompany => ({
  securityId: "x", priceUsdPerShare: 10, capitalizationUsd: 100, forecastPeerContext: "periodic", proFormaLogGrowth,
  comparablePeriods: { current: { revenue: 200, operatingIncome: 20, days: 92 }, prior: { revenue: 100, operatingIncome: 10, days: 92 } },
  dilutedShareEvidence: { current: 1, prior: 1, logShareGrowth }, signals: { revenueGrowth: Math.log(2), marginGrowth: 0 },
});

test("purchased growth is the part of reported growth that pro forma revenue does not support", () => {
  assert.equal(purchasedGrowth(company()), undefined);
  const cashDeal = purchasedGrowth(company(0.1))!;
  assert.ok(Math.abs(cashDeal.sales - (Math.log(2) - 0.1)) < 1e-12);
  assert.equal(cashDeal.paidWithShares, 0);
  assert.equal(cashDeal.revenueSignal, 0.1);
});

test("shares issued for a deal are not counted against the company twice", () => {
  assert.equal(purchasedGrowth(company(0.1, 0.2))!.paidWithShares, 0.2);
  const shareDeal = purchasedGrowth(company(0.1, 0.9))!;
  assert.equal(shareDeal.paidWithShares, shareDeal.sales);
  assert.equal(purchasedGrowth(company(0.1, -0.2))!.paidWithShares, 0);
});

test("pro forma growth above reported growth never adds to a forecast", () => {
  assert.deepEqual(purchasedGrowth(company(0.9)), { sales: 0, paidWithShares: 0, revenueSignal: Math.log(2) });
});
