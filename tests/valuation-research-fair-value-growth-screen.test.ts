import assert from "node:assert/strict";
import test from "node:test";
import { screenGrowth } from "../scripts/valuation-research-fair-value-growth-screen.ts";
import type { FairValueObservation } from "../scripts/valuation-research-future-fair-value.ts";

test("growth controls keep the common forecast sample and weight dates equally", () => {
  const first: FairValueObservation = { formation: "2020-06-30", issuerId: "one", marketCap: 1_000,
    profitableOperator: true, formationClose: 100, observed: { 3: 125 },
    incumbent: { 3: 1, 5: null, 7: null }, candidate: { 3: 125, 5: null, 7: null } };
  const missingPrice = { ...first, issuerId: "two", observed: {}, marketCap: 1_000 };
  const missingForecast = { ...first, issuerId: "three", incumbent: { 3: null, 5: null, 7: null }, marketCap: 8_000 };
  const second = { ...first, formation: "2021-03-31", observed: { 3: 100 }, marketCap: 50 };
  const outcome = screenGrowth([
    { formation: first.formation, through: "2023-06-30", horizon: 3, observations: [first, missingPrice, missingForecast] },
    { formation: second.formation, through: "2024-03-28", horizon: 3, observations: [second] },
  ], 0, [0], { annualPriceGrowthBps: { from: 0, through: 0, step: 1 },
    companyGrowthWeightBps: { from: 0, through: 10_000, step: 10_000 } });

  assert.equal(outcome.testedSettings, 2);
  assert.equal(outcome.formations[0].fixedGrowth[0].maePp, 25);
  assert.equal(outcome.formations[0].matchedCapShare, 0.1);
  assert.deepEqual(outcome.formations[0].fixedGrowth[0].anchoredMinusControlBoundsPp, { lower: -25, upper: 0 });
  assert.equal(outcome.equalFormationBest.companyGrowthWeightBps, 0);
  assert.deepEqual(outcome.bestWhenLeavingOutFormation.map((row) => row.heldOutDifferenceFromAnchoredPp), [25, 0]);
});
