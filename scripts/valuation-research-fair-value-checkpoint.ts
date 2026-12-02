import { scoreFutureFairValue, type FairValueHorizon, type FutureFairValues } from "./valuation-research-future-fair-value.ts";
import { boundFairValueErrorDifferences } from "./valuation-research-fair-value-missing-price.ts";
import type { ForecastRow } from "./valuation-research-prospective.ts";
import type { CorporateAction, VerifiedQuote } from "./valuation-research-wealth.ts";

type DecisionPath = {
  from: string;
  through: string;
  verifiedBy: string;
  actions: readonly CorporateAction[];
  endQuotes: readonly { securityId: string; quote: VerifiedQuote }[];
};

function formationUnitClose(securityId: string, formation: string, through: string, path?: DecisionPath) {
  if (!path || path.from !== formation || path.through !== through || !path.verifiedBy?.trim()) {
    return { status: "missing-verified-decision-path", price: null };
  }
  const quote = path.endQuotes.filter((row) => row.securityId === securityId);
  if (quote.length !== 1 || quote[0].quote.session !== through || !quote[0].quote.source?.trim() ||
      !Number.isFinite(quote[0].quote.close) || quote[0].quote.close <= 0) {
    return { status: "missing-continuing-class-close", price: null };
  }
  let factor = 1;
  const seen = new Set<string>();
  for (const action of path.actions) {
    if (action.securityId !== securityId) continue;
    if (!action.source?.trim() || action.session <= formation || action.session > through) {
      return { status: "unreconciled-actions", price: null };
    }
    if (action.type === "exit" || action.type === "distribution") {
      return { status: "changed-security-or-business-scope", price: null };
    }
    if (action.type === "dividend") continue;
    if (action.type !== "split" || seen.has(action.session) ||
        !Number.isFinite(action.newPerOld) || action.newPerOld <= 0) {
      return { status: "unreconciled-actions", price: null };
    }
    seen.add(action.session);
    factor *= action.newPerOld;
  }
  const price = quote[0].quote.close * factor;
  return Number.isFinite(price) && price > 0 ? { status: "measured", price } :
    { status: "unreconciled-actions", price: null };
}

const noForecasts: FutureFairValues = { 3: null, 5: null, 7: null };
const annualPriceGrowthControls = [400, 800] as const;
const primaryCompanyCap = 100_000_000_000;
type ValueRow = Pick<ForecastRow, "securityId" | "issuerId" | "marketCap" | "quote" | "futureFairValue">;

/** Score price alone on the original share basis from verified decision paths with pinned raw market inputs. */
export function scoreFrozenFutureFairValues(
  forecasts: readonly ValueRow[],
  horizon: 1 | FairValueHorizon,
  formation: string,
  through: string,
  findDecisionPath: (securityId: string) => DecisionPath | undefined,
) {
  if (horizon === 1 || !forecasts.some((row) => row.futureFairValue)) return null;
  const measured = forecasts.flatMap((row) => {
    if (row.futureFairValue?.status !== "eligible") return [];
    if (!row.issuerId || row.marketCap === null || row.quote.price === null) {
      throw new Error(`Missing frozen fair-value issuer, weight or formation close for ${row.securityId}.`);
    }
    const close = formationUnitClose(row.securityId, formation, through, findDecisionPath(row.securityId));
    const reference = row.futureFairValue.incumbent;
    const checkout = row.futureFairValue.checkout;
    return [{ formation, issuerId: row.issuerId, securityId: row.securityId, marketCap: row.marketCap,
      profitableOperator: true, formationClose: row.quote.price, observed: { [horizon]: close.price }, close,
      incumbent: reference?.intrinsic ?? noForecasts, checkout: checkout?.intrinsic ?? noForecasts,
      anchoredIncumbent: reference?.marketAnchored ?? noForecasts, anchoredCheckout: checkout?.marketAnchored ?? noForecasts }];
  });
  const compare = (field: "checkout" | "anchoredIncumbent" | "anchoredCheckout") =>
    scoreFutureFairValue(measured.map((row) => ({ ...row, candidate: row[field] }))).find((row) => row.horizon === horizon)!;
  const valueContributors = measured.flatMap((row) => {
    const observed = row.close.price;
    const baseline = row.incumbent[horizon], candidate = row.anchoredCheckout[horizon];
    if (observed === null || baseline === null || candidate === null) return [];
    const commonFactor = 100 * row.marketCap / row.formationClose;
    return [{
      securityId: row.securityId, marketCap: row.marketCap,
      issuerId: row.issuerId,
      incumbentWeightedError: Math.abs(baseline - observed) * commonFactor,
      candidateWeightedError: Math.abs(candidate - observed) * commonFactor,
    }];
  }).sort((a, b) => b.candidateWeightedError - a.candidateWeightedError || a.securityId.localeCompare(b.securityId));
  const pairedCap = valueContributors.reduce((sum, row) => sum + row.marketCap, 0);
  const eligibleCap = measured.reduce((sum, row) => sum + row.marketCap, 0);
  const priceGrowthControls = annualPriceGrowthControls.map((annualPriceGrowthBps) => {
    const priceFactor = (1 + annualPriceGrowthBps / 10_000) ** horizon;
    const common = measured.map((row) => ({ ...row, candidate: row.anchoredCheckout, incumbent: {
      ...noForecasts,
      [horizon]: row.incumbent[horizon] === null ? null : row.formationClose * priceFactor,
    } }));
    const summarize = (rows: typeof common) => {
      const score = scoreFutureFairValue(rows).find((row) => row.horizon === horizon)!;
      return {
        matchedMarketCap: score.formations[0]?.matchedMarketCap ?? 0,
        priceGrowthMaePp: score.incumbentMaePp,
        checkoutMarketAnchorMaePp: score.candidateMaePp,
        checkoutAnchorMinusPriceGrowthBoundsPp: boundFairValueErrorDifferences(rows, horizon).anchoredMinusIncumbentPp,
      };
    };
    return { annualPriceGrowthBps, overall: summarize(common),
      atLeast100B: summarize(common.filter((row) => row.marketCap >= primaryCompanyCap)) };
  });
  return {
    role: "future-fair-value-price-only",
    horizon, formation, through, eligibleIssuers: measured.length, eligibleMarketCap: eligibleCap,
    outcomeCoverage: Object.fromEntries([...Map.groupBy(measured, (row) => row.close.status)]
      .map(([status, rows]) => [status, { issuers: rows.length, marketCap: rows.reduce((sum, row) => sum + row.marketCap, 0) }])),
    comparisons: { checkoutIntrinsic: compare("checkout"), incumbentMarketAnchor: compare("anchoredIncumbent"),
      checkoutMarketAnchor: compare("anchoredCheckout") },
    missingPriceBounds: boundFairValueErrorDifferences(measured.map((row) => ({ ...row, candidate: row.anchoredCheckout })), horizon),
    priceGrowthControls,
    matchedIssuerIds: valueContributors.map(({ issuerId }) => issuerId).sort(),
    largestCheckoutMarketAnchorErrors: valueContributors.slice(0, 5).map((row) => ({
      securityId: row.securityId, formationCapWeight: row.marketCap / eligibleCap,
      incumbentErrorContributionPp: row.incumbentWeightedError / pairedCap,
      checkoutErrorContributionPp: row.candidateWeightedError / pairedCap,
    })),
  };
}

type CurrentFairValueCheckpoint = NonNullable<ReturnType<typeof scoreFrozenFutureFairValues>>;
type PriceGrowthControl = CurrentFairValueCheckpoint["priceGrowthControls"][number];
type FrozenFairValueCheckpoint = Omit<CurrentFairValueCheckpoint, "priceGrowthControls"> & { priceGrowthControls?: PriceGrowthControl[] };
type GrowthControlSlice = "overall" | "atLeast100B";
type ForecastWindow = { quarter: string; formation: string; through: string };

function selectDisjointWindows<T extends ForecastWindow>(windows: readonly T[]) {
  const selected: T[] = [];
  for (const window of windows.toSorted((a, b) => a.through.localeCompare(b.through) || a.formation.localeCompare(b.formation))) {
    if (!selected.length || window.formation > selected.at(-1)!.through) selected.push(window);
  }
  return selected;
}

function reviewPriceGrowthControl(
  windows: readonly (ForecastWindow & { priceGrowthControls?: readonly PriceGrowthControl[] })[],
  annualPriceGrowthBps: number,
  slice: GrowthControlSlice,
  minimumMaturedCohorts: number,
) {
  const reported = windows.flatMap((window) => {
    const control = window.priceGrowthControls?.find((item) => item.annualPriceGrowthBps === annualPriceGrowthBps)?.[slice];
    return control ? [{ ...window, ...control }] : [];
  });
  const measured = reported.flatMap(({ formation, through, quarter, priceGrowthMaePp, checkoutMarketAnchorMaePp }) =>
    priceGrowthMaePp === null || checkoutMarketAnchorMaePp === null ? [] :
      [{ formation, through, quarter, priceGrowthMaePp, checkoutMarketAnchorMaePp }]);
  const bounded = reported.flatMap(({ formation, through, quarter, checkoutAnchorMinusPriceGrowthBoundsPp: bounds }) =>
    bounds ? [{ formation, through, quarter, ...bounds }] : []);
  const averageScore = (sample: typeof measured) => {
    const count = sample.length;
    const mean = (key: "priceGrowthMaePp" | "checkoutMarketAnchorMaePp") => count
      ? sample.reduce((sum, row) => sum + row[key], 0) / count : null;
    const priceGrowthMaePp = mean("priceGrowthMaePp");
    const checkoutMarketAnchorMaePp = mean("checkoutMarketAnchorMaePp");
    return { cohorts: sample.map(({ quarter }) => quarter), priceGrowthMaePp, checkoutMarketAnchorMaePp,
      checkoutAnchorMinusPriceGrowthPp: priceGrowthMaePp === null || checkoutMarketAnchorMaePp === null
        ? null : checkoutMarketAnchorMaePp - priceGrowthMaePp };
  };
  const averageBounds = (sample: typeof bounded) => ({
    cohorts: sample.map(({ quarter }) => quarter),
    boundsPp: sample.length ? {
      lower: sample.reduce((sum, row) => sum + row.lower, 0) / sample.length,
      upper: sample.reduce((sum, row) => sum + row.upper, 0) / sample.length,
    } : null,
  });
  return {
    status: measured.length < minimumMaturedCohorts ? "below-monitoring-floor" : "descriptive-cohort-comparison",
    averageAcrossFormations: averageScore(measured), disjointFormations: averageScore(selectDisjointWindows(measured)),
    missingPriceBounds: averageBounds(bounded), disjointMissingPriceBounds: averageBounds(selectDisjointWindows(bounded)),
  };
}

/** Give formations equal weight and report a sensitivity using disjoint windows. */
export function reviewFrozenFutureFairValues(
  checkpoints: readonly { quarter: string; score: FrozenFairValueCheckpoint }[], minimumMaturedCohorts: number,
) {
  if (!checkpoints.length) return null;
  const coverage = checkpoints.map(({ quarter, score }) => ({
    quarter, formation: score.formation, through: score.through, eligibleIssuers: score.eligibleIssuers,
    eligibleMarketCap: score.eligibleMarketCap, outcomeCoverage: score.outcomeCoverage,
    matchedMarketCap: score.comparisons.checkoutMarketAnchor.formations[0]?.matchedMarketCap ?? 0,
    ...(score.missingPriceBounds ? { missingPriceBounds: score.missingPriceBounds } : {}),
    ...(score.priceGrowthControls ? { priceGrowthControls: score.priceGrowthControls } : {}),
  }));
  const measured = checkpoints.flatMap(({ quarter, score }) => {
    const { incumbentMaePp, candidateMaePp, unchangedPriceMaePp } = score.comparisons.checkoutMarketAnchor;
    return incumbentMaePp === null || candidateMaePp === null || unchangedPriceMaePp === null ? [] : [{
      quarter, formation: score.formation, through: score.through, incumbentMaePp, candidateMaePp, unchangedPriceMaePp,
      matchedIssuerIds: score.matchedIssuerIds,
    }];
  });
  const disjoint = selectDisjointWindows(measured);
  const summarize = (sample: typeof measured) => {
    const average = (key: "incumbentMaePp" | "candidateMaePp" | "unchangedPriceMaePp") => sample.length
      ? sample.reduce((sum, row) => sum + row[key], 0) / sample.length : null;
    return { cohorts: sample.map(({ quarter }) => quarter), distinctIssuers: new Set(sample.flatMap((row) => row.matchedIssuerIds)).size,
      pairedIssuerFormations: sample.reduce((count, row) => count + row.matchedIssuerIds.length, 0),
      incumbentMaePp: average("incumbentMaePp"), checkoutMarketAnchorMaePp: average("candidateMaePp"),
      unchangedPriceMaePp: average("unchangedPriceMaePp") };
  };
  return { target: "future-fair-value-per-share", measure: "cap-weighted-mae-pct-of-formation-close",
    status: measured.length < minimumMaturedCohorts ? "below-monitoring-floor" : "descriptive-cohort-comparison",
    minimumMaturedCohorts, coverage, averageAcrossFormations: summarize(measured), disjointFormations: summarize(disjoint),
    ...(coverage.some((window) => window.priceGrowthControls) ? {
      priceGrowthControlComparisons: annualPriceGrowthControls.map((annualPriceGrowthBps) => ({ annualPriceGrowthBps,
        overall: reviewPriceGrowthControl(coverage, annualPriceGrowthBps, "overall", minimumMaturedCohorts),
        atLeast100B: reviewPriceGrowthControl(coverage, annualPriceGrowthBps, "atLeast100B", minimumMaturedCohorts),
      })),
    } : {}),
  };
}
