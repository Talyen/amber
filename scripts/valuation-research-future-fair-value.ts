import type { FiveYearScenarioResult, ScenarioAssumptions, ScenarioBasis } from "../src/lib/finance.ts";

export const fairValueHorizons = [3, 5, 7] as const;
export type FairValueHorizon = typeof fairValueHorizons[number];
export type FutureFairValues = Record<FairValueHorizon, number | null>;

const finite = (value: number | null | undefined): value is number => value != null && Number.isFinite(value);
const validPrice = (value: number | null | undefined): value is number => finite(value) && value >= 0;

/** Continue the same base-case DCF from each future year, excluding intervening payouts. */
export function projectFutureFairValue(
  basis: Pick<ScenarioBasis, "netCash">,
  lens: ScenarioAssumptions["lens"],
  projection: FiveYearScenarioResult | null,
): FutureFairValues {
  if (!projection) return { 3: null, 5: null, 7: null };
  const at5 = validPrice(projection.yr5TargetPrice) ? projection.yr5TargetPrice : null;
  const at3 = projection.annualForecasts?.find(({ year }) => year === 3);
  const at4 = projection.annualForecasts?.find(({ year }) => year === 4);
  const at5Forecast = projection.annualForecasts?.find(({ year }) => year === 5);
  const hurdleFactor = 1 + projection.hurdleRatePct / 100;
  const maturityGrowth = 1 + projection.terminalGrowthPct / 100;
  const netCash = lens === "pe" || lens === "ffo" ? 0 : basis.netCash;
  const terminalValue = projection.terminalValuePv * hurdleFactor ** 5;
  const perShare = (value: number, shares: number | undefined) =>
    finite(value) && finite(shares) && shares > 0 ? Math.max(0, value) / shares : null;
  return {
    3: at3 && at4 && at5Forecast && hurdleFactor > 0 ? perShare(
      at4.recurringCashFlow / hurdleFactor + (at5Forecast.recurringCashFlow + terminalValue) / hurdleFactor ** 2 + netCash,
      at3.dilutedShares,
    ) : null,
    5: at5,
    7: at5Forecast && hurdleFactor > 0 && maturityGrowth > 0 ? perShare(
      terminalValue * maturityGrowth ** 2 + netCash, at5Forecast.dilutedShares,
    ) : null,
  };
}

/** Price-level control that uses the model's projected growth from the formation quote. */
export function marketAnchoredFairValue(values: FutureFairValues, todayFairValue: number | null, formationClose: number): FutureFairValues {
  const rescale = (value: number | null) => {
    if (!validPrice(value) || !finite(todayFairValue) || todayFairValue <= 0 ||
        !finite(formationClose) || formationClose <= 0) return null;
    const predicted = value * formationClose / todayFairValue;
    return validPrice(predicted) ? predicted : null;
  };
  return { 3: rescale(values[3]), 5: rescale(values[5]), 7: rescale(values[7]) };
}

export interface FairValueObservation {
  formation: string;
  issuerId: string;
  marketCap: number;
  profitableOperator: boolean;
  formationClose: number;
  observed: Partial<FutureFairValues>;
  incumbent: FutureFairValues;
  candidate: FutureFairValues;
}

type FormationScore = {
  formation: string;
  eligible: number;
  paired: number;
  eligibleMarketCap: number;
  matchedMarketCap: number;
  incumbentMaePp: number | null;
  candidateMaePp: number | null;
  unchangedPriceMaePp: number | null;
};

function scoreFormation(formation: string, rows: FairValueObservation[], horizon: FairValueHorizon): FormationScore {
  let eligibleMarketCap = 0;
  let matchedMarketCap = 0;
  let paired = 0;
  let incumbentError = 0;
  let candidateError = 0;
  let unchangedPriceError = 0;
  for (const row of rows) {
    eligibleMarketCap += row.marketCap;
    const actual = row.observed[horizon];
    const incumbent = row.incumbent[horizon];
    const candidate = row.candidate[horizon];
    if (!validPrice(actual) || !validPrice(incumbent) || !validPrice(candidate)) continue;
    paired++;
    matchedMarketCap += row.marketCap;
    const scale = 100 * row.marketCap / row.formationClose;
    incumbentError += Math.abs(incumbent - actual) * scale;
    candidateError += Math.abs(candidate - actual) * scale;
    unchangedPriceError += Math.abs(row.formationClose - actual) * scale;
  }
  return { formation, eligible: rows.length, paired, eligibleMarketCap, matchedMarketCap,
    incumbentMaePp: matchedMarketCap ? incumbentError / matchedMarketCap : null,
    candidateMaePp: matchedMarketCap ? candidateError / matchedMarketCap : null,
    unchangedPriceMaePp: matchedMarketCap ? unchangedPriceError / matchedMarketCap : null };
}

/** Cap-weighted error within formation and equal weight across formation dates. */
export function scoreFutureFairValue(observations: FairValueObservation[]) {
  const eligible = observations.filter((row) => row.profitableOperator);
  const identities = new Set<string>();
  for (const row of eligible) {
    const key = JSON.stringify([row.formation, row.issuerId]);
    if (!row.formation || !row.issuerId || !finite(row.marketCap) || row.marketCap <= 0 ||
        !finite(row.formationClose) || row.formationClose <= 0 || identities.has(key)) {
      throw new Error("Fair-value scoring requires one share class per issuer and valid formation weights and prices.");
    }
    identities.add(key);
  }
  const groups = [...Map.groupBy(eligible, (row) => row.formation)].sort(([a], [b]) => a.localeCompare(b));
  return fairValueHorizons.map((horizon) => {
    const formations = groups.map(([formation, rows]) => scoreFormation(formation, rows, horizon));
    const mean = (metric: "incumbentMaePp" | "candidateMaePp" | "unchangedPriceMaePp") => {
      const available = formations.flatMap((score) => score[metric] ?? []);
      return available.length ? available.reduce((sum, error) => sum + error, 0) / available.length : null;
    };
    return {
      horizon, formations, incumbentMaePp: mean("incumbentMaePp"), candidateMaePp: mean("candidateMaePp"),
      unchangedPriceMaePp: mean("unchangedPriceMaePp"),
    };
  });
}
