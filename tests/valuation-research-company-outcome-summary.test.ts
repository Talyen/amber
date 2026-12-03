import assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeIssuerAccuracy } from "../scripts/valuation-research-company-breadth.ts";
import { exactShortlistSizeBounds, summarizeHorizonEvidence } from "../scripts/valuation-research-company-horizon-evidence.ts";
import { companyMaeDifferenceBounds } from "../scripts/valuation-research-disjoint.ts";
import { formatCompanyOutcomeReview } from "../scripts/valuation-research-company-outcome-summary.ts";

test("the company outcome summary keeps pending horizons and paired winner bounds visible", () => {
  const candidate = "equalBlendCappedAt40Pct", priorModel = "upsideProtected";
  const model = { priceError: { maePp: 17.2 }, priceErrorDifferenceBounds: { [priorModel]: { maePp: [-2.3, 0.9] as const } } };
  const original = { eligible: 12, matched: 9, comparisons: { [candidate]: model },
    thresholdCallDifferenceVersusPrior: { extraWinnerBounds: [1, 2] as const } };
  const wider = { ...original, eligible: 14, matched: 10,
    sameSizeShortlist: { picksPerMethod: 3, methods: { [candidate]: { hits: 1, extraHitBounds: [0, 0] as const },
      marketCapitalization: { hits: 2, extraHitBounds: [0, 2] as const } } } };
  const summary = formatCompanyOutcomeReview({ scope: "registered forward comparisons", cohorts: [
    { cohort: "one-five", horizon: 5, closeAt: "2026-12-31T21:00:00Z", status: "scored", scoreReceiptSha256: "a".repeat(64),
      calledTargetAccuracy: { registrationSha256: "b".repeat(64), rosterRegistrationSha256: "c".repeat(64),
        workingForecast: candidate, eligible: 14, selected: 3, score: { horizon: 5, workingForecast: candidate,
          calls: { eligible: 3, matched: 2, verifiedTargetReached: 1, verifiedMajorWinners: 1,
            errors: { [candidate]: { maePp: 8 }, fixed10: { maePp: 12 }, fixed8: { maePp: 16 } } },
          otherEligible: { eligible: 11, matched: 8, verifiedTargetReached: 3, verifiedMajorWinners: 2, errors: {} } } } },
    { cohort: "two-five", horizon: 5, closeAt: "2027-06-30T20:00:00Z", status: "waiting-for-close" },
    { cohort: "one-seven", horizon: 7, closeAt: "2027-01-29T21:00:00Z", status: "waiting-for-close" },
  ], horizons: { 5: { capitalizationCuts: { "100000000000": original },
    recoveredHealthComparison: { capitalizationCutUsd: 100e9, views: { recoveredHealth: wider } } } },
  calendarDependence: { 5: { original: { maximumDisjointRegisteredWindows: 1, maximumDisjointMatchedWindows: 1 } } },
  fiveYearChallengerDecision: { status: "awaiting-outcomes", cohorts: [{ cohort: "two-five", status: "waiting-for-close" }] } },
  { candidate, priorModel, priceControls: [priorModel], primaryCapitalizationUsd: 100e9, sensitivityCapitalizationUsd: 50e9 });
  assert.match(summary, /## 5 years\n\n1 of 2 cohorts scored\./);
  assert.match(summary, /\| Original ≥\$100B \| 9\/12 \| 17\.2 \| \[-2\.3, \+0\.9\] \| \[\+1, \+2\] \| Unavailable \|/);
  assert.match(summary, /\| Wider ≥\$100B \| 10\/14 \|.*1 vs 2 in 3 each \(\[-2, 0\]\)/);
  assert.match(summary, /Price accuracy on the qualifying shortlist/);
  assert.match(summary, /\| one-five \| 2\/3 \| 1 \| 1 \| 8\.0 \| 12\.0 \| 16\.0 \|/);
  assert.doesNotMatch(summary, /\| two-five \| 0\/0/);
  assert.match(summary, /## 7 years\n\n0 of 1 cohorts scored\.\n/);
  assert.match(summary, /## Five-year shadow review eligibility\n\nWaiting for both registered five-year outcomes\./);
  assert.match(summary, /## Archived scores\n\n- one-five `a{64}`\n$/);
  assert.doesNotMatch(summary, /Original ≥\$50B/);
});

test("the three-year report leads with the operating model and orients both winner comparisons to it", () => {
  const candidate = "equalBlendCappedAt40Pct", priorModel = "upsideProtected";
  const lead = { priceError: { maePp: 18.1 }, priceErrorDifferenceBounds: {
    [candidate]: { maePp: [-3, -1] }, fixed8: { maePp: [-2, 1] }, fixed10: { maePp: [-4, 0] },
  } };
  const prior = { eligible: 5, matched: 4, comparisons: { [priorModel]: lead },
    thresholdCallDifferenceVersusPrior: { extraWinnerBounds: [1, 2] },
    sameSizeShortlist: { picksPerMethod: 4, methods: {
      [priorModel]: { hits: 1, unresolved: 2, extraHitBounds: [-1, 2] },
      marketCapitalization: { hits: 2, unresolved: 1, extraHitBounds: [0, 1] },
    } } };
  const summary = formatCompanyOutcomeReview({ scope: "registered forward comparisons", cohorts: [
    { cohort: "december-2023", horizon: 3, closeAt: "2026-12-31T21:00:00Z", status: "scored" },
    { cohort: "december-2021", horizon: 5, closeAt: "2026-12-31T21:00:00Z", status: "waiting-for-close" },
  ], horizons: { 3: { capitalizationCuts: {}, largestCompanyComparison: prior,
    companyRanking: { informativeDates: 1, pairs: 6, verified: 5, winners: 2, dates: [],
      methods: Object.fromEntries([[priorModel, 0.7], [candidate, 0.6], ["marketCapitalization", 0.5]].map(([method, rate]) =>
        [method, { pairAgreement: Number(rate), capitalPairAgreement: null, pairedGapVsSize: null, allOutcomeGapBoundsVsSize: null }])) },
  } } },
  { candidate, priorModel, priceControls: [priorModel, "fixed8", "fixed10"],
    primaryCapitalizationUsd: 100e9, sensitivityCapitalizationUsd: 50e9 });
  assert.match(summary, /Operating lead MAE \(pp\) \| MAE gap vs Capped blend/);
  assert.match(summary, /Threshold winners vs Capped blend/);
  assert.match(summary, /registered capped-blend pick count/);
  assert.match(summary, /Winner ranking across 6 verified pairs: operating lead 70.0%, capped blend 60.0%, size 50.0%/);
  assert.match(summary, /\| Five largest per cohort \| 4\/5 \| 18\.1 \| \[-3\.0, -1\.0\] \| \[-2\.0, \+1\.0\] \| \[-4\.0, 0\.0\] \| \[-2, -1\] \| 1 vs 2 in 4 each \(\[-2, \+1\]\) \|/);
});

test("the largest-company error gap bounds include all capitalization and reverse between methods", () => {
  const companies = [{ price: 100, weight: 3, forecasts: { lead: 110, fixed: 120 }, observed: 100 },
    { price: 100, weight: 1, forecasts: { lead: 140, fixed: 100 }, observed: null }];
  assert.deepEqual(companyMaeDifferenceBounds(companies, "lead", "fixed"), [-17.5, 2.5]);
  assert.deepEqual(companyMaeDifferenceBounds(companies, "fixed", "lead"), [-2.5, 17.5]);
});


test("issuer-weighted price error gives each issuer one typical capitalization weight", () => {
  const measured = summarizeIssuerAccuracy([
    [{ issuerId: "A", weight: 100, errorsPp: { lead: -12 } }],
    [{ issuerId: "A", weight: 300, errorsPp: { lead: 24 } }, { issuerId: "B", weight: 100, errorsPp: { lead: 6 } }],
  ], ["lead"]);
  assert.deepEqual(measured, { matchedObservations: 3, matchedIssuers: 2, repeatedMatchedIssuers: 1, maePp: { lead: 14 } });
  assert.equal(summarizeIssuerAccuracy([[]], ["lead"]), undefined);
});

test("horizon evidence distinguishes qualifying stock selection from the price forecast", () => {
  const lead = "upsideProtected", capped = "equalBlendCappedAt40Pct";
  const roster = { comparisons: { [lead]: { priceError: { formations: 1 }, priceErrorDifferenceBounds: {
    fixed8: { maePp: [-5, -2] }, fixed10: { maePp: [-3, -1] },
  } }, fixed8: { priceError: { formations: 1 } }, fixed10: { priceError: { formations: 1 } } },
    sameSizeShortlist: { picksPerMethod: 2, methods: {
      [lead]: { hits: 1, unresolved: 1, extraHitBounds: [0, 0], winnerDifferenceBoundsVsSize: [1, 1] as const },
      marketCapitalization: { hits: 0, unresolved: 1, extraHitBounds: [0, 1] },
    } } };
  const panel = { workingModel: lead, recoveredHealthComparison: { views: { recoveredHealth: roster } }, largestCompanyComparison: roster };
  const complete = summarizeHorizonEvidence([{ horizon: 3, status: "scored" }, { horizon: 7, status: "waiting-for-close" }], { 3: panel }, capped);
  assert.ok(complete[3].status === "evaluated");
  assert.equal(complete[3].price.status, "company-forecast-led");
  assert.equal(complete[3].shortlist.status, "company-ranking-led");
  assert.equal(complete[7].status, "awaiting-outcomes");

  const losingRoster = { ...roster, comparisons: { ...roster.comparisons, [lead]: {
    priceError: { formations: 1 },
    priceErrorDifferenceBounds: { fixed8: { maePp: [1, 2] }, fixed10: { maePp: [2, 3] } },
  } } };
  const losingPanel = { ...panel, recoveredHealthComparison: { views: { recoveredHealth: losingRoster } },
    largestCompanyComparison: losingRoster };
  const schedule = [{ horizon: 3, status: "scored" }, { horizon: 5, status: "scored" },
    { horizon: 7, status: "waiting-for-close" }];
  const threeWins = summarizeHorizonEvidence(schedule, { 3: panel, 5: losingPanel }, capped);
  assert.ok(threeWins[3].status === "evaluated");
  assert.equal(threeWins[3].price.status, "company-forecast-led");
  assert.ok(threeWins[5].status === "evaluated");
  assert.equal(threeWins[5].price.status, "fixed-path-led");
  assert.equal(threeWins[7].status, "awaiting-outcomes");

  const fiveWins = summarizeHorizonEvidence(schedule, { 3: losingPanel, 5: panel }, capped);
  assert.ok(fiveWins[3].status === "evaluated");
  assert.equal(fiveWins[3].price.status, "fixed-path-led");
  assert.ok(fiveWins[5].status === "evaluated");
  assert.equal(fiveWins[5].price.status, "company-forecast-led");
  assert.equal(fiveWins[7].status, "awaiting-outcomes");

  const sevenWins = summarizeHorizonEvidence(
    [{ horizon: 3, status: "scored" }, { horizon: 5, status: "scored" }, { horizon: 7, status: "scored" }],
    { 3: losingPanel, 5: losingPanel, 7: panel }, capped);
  assert.ok(sevenWins[3].status === "evaluated");
  assert.equal(sevenWins[3].price.status, "fixed-path-led");
  assert.ok(sevenWins[5].status === "evaluated");
  assert.equal(sevenWins[5].price.status, "fixed-path-led");
  assert.ok(sevenWins[7].status === "evaluated");
  assert.equal(sevenWins[7].price.status, "company-forecast-led");

  const noCalls = { ...roster, sameSizeShortlist: { ...roster.sameSizeShortlist, picksPerMethod: 0 } };
  const alternative = { ...panel, recoveredHealthComparison: { views: { recoveredHealth: noCalls } }, largestCompanyComparison: undefined };
  const missing = summarizeHorizonEvidence([{ horizon: 3, status: "scored" }], { 3: alternative }, capped);
  assert.ok(missing[3].status === "evaluated");
  assert.equal(missing[3].price.status, "insufficient-evidence");
  assert.equal(missing[3].shortlist.status, "no-picks");

  const older = { ...roster.sameSizeShortlist, methods: { ...roster.sameSizeShortlist.methods,
    [lead]: { hits: 1, unresolved: 1, extraHitBounds: [0, 0] } } };
  assert.equal(exactShortlistSizeBounds(older, lead, capped), undefined);
  assert.deepEqual(exactShortlistSizeBounds(roster.sameSizeShortlist, lead, capped), [1, 1]);

  const twoCohorts = summarizeHorizonEvidence([{ horizon: 5, status: "scored" }, { horizon: 5, status: "waiting-for-close" }], { 5: panel }, capped);
  assert.equal(twoCohorts[5].status, "awaiting-outcomes");
  assert.ok(!("price" in twoCohorts[5]));
});
