import assert from "node:assert/strict";
import { test } from "node:test";
import { boundFairValueErrorDifferences } from "../scripts/valuation-research-fair-value-missing-price.ts";
import type { FairValueObservation } from "../scripts/valuation-research-future-fair-value.ts";

test("missing price bounds use formation-cap weighting and all paired forecasts", () => {
  const row: FairValueObservation = { formation: "2020-06-30", issuerId: "observed", marketCap: 300,
    profitableOperator: true, formationClose: 100, observed: { 5: 80 },
    incumbent: { 3: null, 5: 110, 7: null }, candidate: { 3: null, 5: 90, 7: null } };
  const missing: FairValueObservation = { ...row, issuerId: "missing", marketCap: 100, observed: { 5: null },
    incumbent: { 3: null, 5: 120, 7: null }, candidate: { 3: null, 5: 100, 7: null } };
  const withheld: FairValueObservation = { ...row, issuerId: "no-forecast", marketCap: 100,
    candidate: { 3: null, 5: null, 7: null } };
  const result = boundFairValueErrorDifferences([row, missing, withheld], 5);
  assert.equal(result.forecastableIssuers, 2);
  assert.equal(result.observedIssuers, 1);
  assert.equal(result.forecastableShareOfEligibleCap, 0.8);
  assert.equal(result.missingPriceShareOfForecastableCap, 0.25);
  assert.deepEqual(result.anchoredMinusIncumbentPp, { lower: -20, upper: -10 });
  assert.deepEqual(result.anchoredMinusFlatPp, { lower: -7.5, upper: -7.5 });
});
