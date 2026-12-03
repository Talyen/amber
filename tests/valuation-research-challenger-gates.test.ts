import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewCompanyFiveYearChallengers } from "../scripts/valuation-research-challenger-gates.ts";

const capped = "equalBlendCappedAt40Pct";
const growth = "issuerGrowthScenarios";
const margin = "incrementalMarginCapped";
const cohorts = [
  { cohort: "december-2023", horizon: 3, status: "scored" },
  { cohort: "december-2021", horizon: 5, status: "scored" },
  { cohort: "june-2022", horizon: 5, status: "scored" },
];

function comparison(maePp: number, rmsePp: number, withoutLargestMaePp: number) {
  return { priceError: { formations: 2, maePp, rmsePp },
    priceErrorWithoutLargestEachFormation: { formations: 2, maePp: withoutLargestMaePp, rmsePp } };
}

function reports() {
  const growthScenarioComparison = {
    comparisons: {
      [capped]: comparison(44, 66, 40), [growth]: comparison(42, 63, 38),
      peerGrowthScenarios: comparison(43, 62, 39),
    },
    pairedMaeDifferenceVsCapped: [-3, -1],
    sameSizeShortlist: { picksPerMethod: 8, methods: { [capped]: { hits: 3 }, [growth]: { hits: 4 } } },
  };
  const incrementalMarginComparison = {
    comparisons: {
      [capped]: comparison(44, 66, 40), [margin]: comparison(43, 61, 39),
      flatMarginCapped: comparison(45, 62, 41),
    },
    pairedMaeDifferenceVsCapped: [-2, 0.5],
    sameSizeShortlist: { picksPerMethod: 8, methods: { [capped]: { hits: 3 }, [margin]: { hits: 3 } } },
  };
  return { growthScenarioComparison, incrementalMarginComparison };
}

test("a scored three-year outcome cannot fill the second registered five-year window", () => {
  const partial = cohorts.map(row => row.cohort === "june-2022" ? { ...row, status: "waiting-for-close" } : row);
  assert.deepEqual(reviewCompanyFiveYearChallengers(partial, reports(), capped), {
    status: "awaiting-outcomes",
    cohorts: [{ cohort: "december-2021", status: "scored" }, { cohort: "june-2022", status: "waiting-for-close" }],
  });
});

test("each challenger applies its own gate on the same reference scores", () => {
  const result = reviewCompanyFiveYearChallengers(cohorts, reports(), capped);
  assert.ok(result.decisions);
  assert.equal(result.decisions[growth].status, "eligible-for-shadow-review");
  assert.equal(result.decisions[growth].checks.rmseDifferenceVsSpecialtyControlPp, undefined);
  assert.equal(result.decisions[margin].status, "does-not-advance");
  assert.deepEqual(result.decisions[margin].checks.upperMaeDifferenceVsCappedPp, { value: 0.5, passes: false });
  assert.deepEqual(result.incrementalMarginMinusGrowthScenarios, { maePp: 1, rmsePp: -2, sameSizeHits: -1 });
});

test("a partial largest-company comparison leaves the challenger without enough evidence", () => {
  const input = reports();
  const growthError = input.growthScenarioComparison.comparisons[growth];
  growthError.priceErrorWithoutLargestEachFormation.formations = 1;
  const result = reviewCompanyFiveYearChallengers(cohorts, input, capped);
  assert.ok(result.decisions);
  assert.equal(result.decisions[growth].status, "insufficient-evidence");
  assert.deepEqual(result.decisions[growth].checks.maeDifferenceWithoutLargestVsCappedPp, { value: null, passes: null });
});

test("a reference mismatch prevents a head-to-head decision", () => {
  const input = reports();
  input.incrementalMarginComparison.comparisons[capped].priceError.maePp++;
  assert.throws(() => reviewCompanyFiveYearChallengers(cohorts, input, capped), /share the capped reference scores/);
});
