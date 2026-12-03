import assert from "node:assert/strict";
import { test } from "node:test";
import { computeFiveYearScenario } from "../src/lib/finance.ts";
import {
  marketAnchoredFairValue, projectFutureFairValue, scoreFutureFairValue, type FairValueObservation,
} from "../scripts/valuation-research-future-fair-value.ts";

test("forward fair value rolls the existing scenario from year three through year seven", () => {
  const basis = { netCash: 100 };
  const projection = computeFiveYearScenario({
    ...basis, currentPrice: 60, dilutedShares: 10, baseRevenue: 1000,
    revGrowthPct: 5, terminalGrowthPct: 3, currentTrueFcfMarginPct: 10, targetTrueFcfMarginPct: 15,
    exitMultiple: 14, hurdleRatePct: 10,
  });
  const target = projectFutureFairValue(basis, "fcf", projection);
  const [, , , year4, year5] = projection.annualForecasts!;
  const terminalValue = year5.lensMetric * 14;
  const expectedAt3 = (year4.recurringCashFlow / 1.1 + (year5.recurringCashFlow + terminalValue) / 1.1 ** 2 + 100) / 10;
  assert.ok(Math.abs(target[3]! - expectedAt3) < 1e-9);
  assert.equal(target[5], projection.yr5TargetPrice);
  assert.ok(Math.abs(target[7]! - (terminalValue * 1.03 ** 2 + 100) / 10) < 1e-9);
  assert.deepEqual(projectFutureFairValue(basis, "fcf", null), { 3: null, 5: null, 7: null });
  assert.deepEqual(marketAnchoredFairValue({ 3: 95, 5: 110, 7: null }, 90, 180), { 3: 190, 5: 220, 7: null });
});

test("the largest profitable operators drive error while unavailable quotes remain in coverage", () => {
  const row: FairValueObservation = {
    formation: "2020-06-30", issuerId: "large", marketCap: 1000, profitableOperator: true,
    formationClose: 100, observed: { 5: 150 }, incumbent: { 3: null, 5: 100, 7: null },
    candidate: { 3: null, 5: 140, 7: null },
  };
  const rows = [
    row,
    { ...row, issuerId: "small", marketCap: 10, incumbent: { ...row.incumbent, 5: 150 }, candidate: { ...row.candidate, 5: 100 } },
    { ...row, issuerId: "missing", marketCap: 500, observed: { 5: null } },
    { ...row, issuerId: "unprofitable", marketCap: 10_000, profitableOperator: false },
  ];
  const [three, five, seven] = scoreFutureFairValue(rows);
  assert.equal(three.incumbentMaePp, null);
  assert.equal(seven.candidateMaePp, null);
  assert.equal(five.incumbentMaePp, 50_000 / 1010);
  assert.equal(five.candidateMaePp, 10_500 / 1010);
  assert.equal(five.formations[0].eligibleMarketCap, 1510);
  assert.equal(five.formations[0].matchedMarketCap, 1010);
  assert.throws(() => scoreFutureFairValue([row, row]), /one share class per issuer/);
});
