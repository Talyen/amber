import assert from "node:assert/strict";
import { test } from "node:test";
import { applyProvisionalTail } from "../scripts/valuation-research-fair-value-five-year-tail-score.ts";
import { screenGrowth } from "../scripts/valuation-research-fair-value-growth-screen.ts";
import { boundFairValueErrorDifferences } from "../scripts/valuation-research-fair-value-missing-price.ts";
import { archivedPriceActionBasis, comparablePrice, type Mark } from "../scripts/valuation-research-fair-value-window-score.ts";
import { type FairValueObservation, marketAnchoredFairValue, projectFutureFairValue, scoreFutureFairValue } from "../scripts/valuation-research-future-fair-value.ts";
import { computeFiveYearScenario } from "../src/lib/finance.ts";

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

const issuer = { securityId: "class-a", issuerId: "issuer", formationClose: 100, marketCap: 200_000_000_000 };
const mark: Mark = { securityId: "class-a", formationClose: 100, terminalClose: 75,
  formationSourceSha256: "a".repeat(64), terminalSourceSha256: "b".repeat(64), terminalCheckSha256: "c".repeat(64) };
const formation = "2021-03-31", through = "2024-03-28";
const path = (actions: object[]) => ({ securityId: "class-a", terminalClassCorroborated: true, reason: null,
  fromDecision: { status: "filled", entry: { session: "2020-06-30", close: 95, source: "archive" },
    actions, endQuotes: { "class-a": { session: "2025-06-30", close: 80, source: "archive" } } } }) as
  unknown as Parameters<typeof comparablePrice>[1];
const split = (session: string) => ({ type: "split", securityId: "class-a", session, newPerOld: 2, source: "issuer" });

test("only in-window verified splits convert terminal price", () => {
  const result = comparablePrice(issuer, path([split("2020-12-01"), split("2022-06-01"), split("2025-01-01")]),
    mark, formation, through, () => true);
  assert.deepEqual(result, { price: 150, reason: "observed", split: true });
});

test("an action-only screen rejects incomplete archive windows and retains the original share basis", () => {
  const laterFormation = "2022-06-30";
  const terminal = "2025-06-30";
  const original = path([split("2021-01-01"), split(laterFormation), split(terminal)]);
  const basis = archivedPriceActionBasis(original, issuer.securityId, laterFormation, terminal);
  assert.deepEqual(basis, { factor: 2, reason: "qualified-action-path", split: true });
  assert.throws(() => archivedPriceActionBasis(original, issuer.securityId, laterFormation, "2025-07-01"), /full interval/);
  assert.equal(archivedPriceActionBasis(original, "different-class", laterFormation, terminal).reason, "missing-original-action-path");
});

test("withholds interval distributions, missing original path, missing marks and mismatched formation", () => {
  assert.equal(comparablePrice(issuer, path([{ type: "distribution", securityId: "class-a", session: "2023-01-01" }]),
    mark, formation, through, () => true).reason, "in-window-exit-or-distribution");
  assert.equal(comparablePrice(issuer, path([{ type: "exit", securityId: "class-a", session: "2022-01-01" }]),
    mark, formation, through, () => true).reason, "in-window-exit-or-distribution");
  assert.equal(comparablePrice(issuer, path([{ type: "exit", securityId: "class-a", session: "2020-12-01" }]),
    mark, formation, through, () => true).reason, "original-class-exited-before-formation");
  assert.equal(comparablePrice(issuer, undefined, mark, formation, through, () => true).reason, "missing-original-action-path");
  assert.equal(comparablePrice(issuer, path([]), undefined, formation, through, () => true).reason, "missing-qualified-market");
  assert.equal(comparablePrice(issuer, path([]), { ...mark, formationClose: 99 }, formation, through, () => true).reason,
    "formation-or-terminal-price-mismatch");
  assert.equal(comparablePrice(issuer, path([]), mark, formation, through, () => false).reason, "missing-source-object");
  assert.throws(() => comparablePrice(issuer, path([]), { ...mark, terminalCheckSha256: mark.terminalSourceSha256 },
    formation, through, () => true), /distinct source/);
});

test("a tail flag or missing original proof withholds the price", () => {
  const known = { price: 150, reason: "observed", split: true };
  assert.deepEqual(applyProvisionalTail(known, []), { price: 150, reason: "provisional-no-tail-lead" });
  for (const flag of ["market-split", "filing-split-interval", "nasdaq-action-headline", "sec-form25"]) {
    assert.deepEqual(applyProvisionalTail(known, [flag]), { price: null, reason: "tail-action-lead" });
  }
  assert.deepEqual(applyProvisionalTail({ price: null, reason: "missing-original-action-path", split: false }, []),
    { price: null, reason: "missing-original-action-path" });
});
