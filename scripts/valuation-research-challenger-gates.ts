import assert from "node:assert/strict";

type PriceError = { formations: number; maePp: number; rmsePp: number };
type Comparison = { priceError: PriceError | null; priceErrorWithoutLargestEachFormation: PriceError | null };
type ChallengerSummary = {
  comparisons: Record<string, Comparison>;
  pairedMaeDifferenceVsCapped: number[] | null;
  sameSizeShortlist: { picksPerMethod: number; methods: Record<string, { hits: number }> };
};
type FiveYearSummaries = {
  growthScenarioComparison?: ChallengerSummary;
  incrementalMarginComparison?: ChallengerSummary;
};
type ReviewedCohort = { cohort: string; horizon: number; status: string };

const growthScenarios = "issuerGrowthScenarios";
const incrementalMargins = "incrementalMarginCapped";

function priceDifference(candidate: PriceError | null | undefined, control: PriceError | null | undefined,
  expected: number, metric: "maePp" | "rmsePp") {
  if (candidate?.formations !== expected || control?.formations !== expected) return null;
  return candidate[metric] - control[metric];
}

function registeredChecks(summary: ChallengerSummary, expected: number, candidate: string, capped: string,
  specialtyControl: string, compareSpecialtyRmse: boolean) {
  const estimate = summary.comparisons[candidate];
  const baseline = summary.comparisons[capped];
  const specialty = summary.comparisons[specialtyControl];
  const gap = (control: Comparison | undefined, metric: "maePp" | "rmsePp") =>
    priceDifference(estimate?.priceError, control?.priceError, expected, metric);
  const hits = summary.sameSizeShortlist.methods[candidate]?.hits;
  const baselineHits = summary.sameSizeShortlist.methods[capped]?.hits;
  const metrics = {
    maeDifferenceVsCappedPp: gap(baseline, "maePp"),
    rmseDifferenceVsCappedPp: gap(baseline, "rmsePp"),
    maeDifferenceVsSpecialtyControlPp: gap(specialty, "maePp"),
    ...(compareSpecialtyRmse ? { rmseDifferenceVsSpecialtyControlPp: gap(specialty, "rmsePp") } : {}),
    maeDifferenceWithoutLargestVsCappedPp: priceDifference(estimate?.priceErrorWithoutLargestEachFormation,
      baseline?.priceErrorWithoutLargestEachFormation, expected, "maePp"),
    upperMaeDifferenceVsCappedPp: summary.pairedMaeDifferenceVsCapped?.[1] ?? null,
    sameSizeHitDifferenceVsCapped: hits === undefined || baselineHits === undefined ? null : hits - baselineHits,
  };
  const checks = Object.fromEntries(Object.entries(metrics).map(([metric, value]) => [metric, {
    value,
    passes: value === null ? null : metric === "sameSizeHitDifferenceVsCapped" ? value >= 0 : value < 0,
  }]));
  const results = Object.values(checks);
  const status = results.some(check => check.passes === null) ? "insufficient-evidence"
    : results.every(check => check.passes) ? "eligible-for-shadow-review" : "does-not-advance";
  return { specialtyControl, status, checks };
}

export function reviewCompanyFiveYearChallengers(cohorts: readonly ReviewedCohort[], fiveYear: FiveYearSummaries | undefined,
  capped: string) {
  const required = cohorts.filter(cohort => cohort.horizon === 5).map(({ cohort, status }) => ({ cohort, status }));
  assert.equal(required.length, 2, "Both registered five-year cohorts are required.");
  if (required.some(cohort => cohort.status !== "scored")) return { status: "awaiting-outcomes", cohorts: required };

  const growth = fiveYear?.growthScenarioComparison;
  const margin = fiveYear?.incrementalMarginComparison;
  assert.ok(growth && margin, "Both challenger comparisons must be scored on the registered five-year outcomes.");
  assert.deepEqual(growth.comparisons[capped], margin.comparisons[capped], "The challengers must share the capped reference scores.");
  assert.equal(growth.sameSizeShortlist.picksPerMethod, margin.sameSizeShortlist.picksPerMethod);
  assert.deepEqual(growth.sameSizeShortlist.methods[capped], margin.sameSizeShortlist.methods[capped]);
  const growthError = growth.comparisons[growthScenarios]?.priceError;
  const marginError = margin.comparisons[incrementalMargins]?.priceError;
  const growthHits = growth.sameSizeShortlist.methods[growthScenarios]?.hits;
  const marginHits = margin.sameSizeShortlist.methods[incrementalMargins]?.hits;
  return {
    status: "evaluated",
    cohorts: required,
    decisions: {
      [growthScenarios]: registeredChecks(growth, required.length, growthScenarios, capped, "peerGrowthScenarios", false),
      [incrementalMargins]: registeredChecks(margin, required.length, incrementalMargins, capped, "flatMarginCapped", true),
    },
    incrementalMarginMinusGrowthScenarios: {
      maePp: priceDifference(marginError, growthError, required.length, "maePp"),
      rmsePp: priceDifference(marginError, growthError, required.length, "rmsePp"),
      sameSizeHits: marginHits === undefined || growthHits === undefined ? null : marginHits - growthHits,
    },
  };
}
