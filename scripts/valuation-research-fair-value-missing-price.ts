import { pairedAbsoluteErrorBounds } from "./valuation-research-calibration.ts";
import type { FairValueHorizon, FairValueObservation } from "./valuation-research-future-fair-value.ts";

const validPrice = (value: number | null | undefined): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

/** Bound paired error differences over the forecastable cohort even when terminal prices are missing. */
export function boundFairValueErrorDifferences(observations: readonly FairValueObservation[], horizon: FairValueHorizon) {
  const eligible = observations.filter((row) => row.profitableOperator);
  const pairs = eligible.flatMap((row) => {
    const first = row.candidate[horizon], second = row.incumbent[horizon];
    if (!validPrice(first) || !validPrice(second)) return [];
    const actual = row.observed[horizon];
    return [{ first, second, actual: validPrice(actual) ? actual : null,
      flat: row.formationClose, marketCap: row.marketCap }];
  });
  const sumCap = (rows: readonly { marketCap: number }[]) => rows.reduce((sum, row) => sum + row.marketCap, 0);
  const eligibleCap = sumCap(eligible);
  const pairedCap = sumCap(pairs);
  const resolved = pairs.filter(({ actual }) => actual !== null);
  const against = (reference: "second" | "flat") =>
    pairedAbsoluteErrorBounds(pairs.map((row) => {
      const weight = pairs.length * (row.marketCap / pairedCap) * 100 / row.flat;
      return { first: row.first * weight, second: row[reference] * weight,
        actual: row.actual === null ? null : row.actual * weight };
    })).fullSampleMaeDifferenceBoundsPctPoints;
  return {
    forecastableIssuers: pairs.length, observedIssuers: resolved.length,
    forecastableShareOfEligibleCap: eligibleCap ? pairedCap / eligibleCap : null,
    missingPriceShareOfForecastableCap: pairedCap ? (pairedCap - sumCap(resolved)) / pairedCap : null,
    anchoredMinusIncumbentPp: against("second"), anchoredMinusFlatPp: against("flat"),
  };
}
