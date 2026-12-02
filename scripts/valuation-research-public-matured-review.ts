import { checkpointSessions, currentCheckpoints as currentBaseCheckpoints, type CheckpointReceipt as BaseReceipt } from "./valuation-research-checkpoint.ts";
import { reviewFrozenFutureFairValues } from "./valuation-research-fair-value-checkpoint.ts";
import type { ProspectiveQuarter } from "./valuation-research-prospective-clock.ts";
import type { ResearchCalendar } from "./valuation-research-time.ts";
import { exchangeDate } from "../src/lib/market-price.ts";
type BaseResult = BaseReceipt["result"];
type BasePortfolio = NonNullable<BaseResult["portfolio"]>[string];
type ScoredPortfolio = BasePortfolio & { minimumTerminalNetWealth?: number | null };
type Pair = { candidate: string; reference: string; equalWeight?: string;
  matchedIncumbent?: { checkout: string; incumbent: string; terminalCheckoutMinusIncumbent: unknown };
  research?: { group: string; target: string }; terminalCandidateMinusReference: unknown;
  terminalCandidateMinusEqualWeight?: unknown; terminalReferenceMinusEqualWeight?: unknown };
type ActualPair = { checkout: string; incumbent: string; cashYield: string; terminalCheckoutMinusIncumbent: unknown;
  terminalCheckoutMinusCashYield: unknown; terminalIncumbentMinusCashYield: unknown };
type Summary = NonNullable<BaseResult["fundamentals"]>["cashFlowPerShare"];
type ReviewResult = Omit<BaseResult, "portfolio"> & {
  portfolio: Record<string, ScoredPortfolio> | null;
  fundamentalsBySize?: Record<FundamentalSize, NonNullable<BaseResult["fundamentals"]>>;
  pairedPortfolioWealth?: Record<string, Pair>;
  actualCoveragePortfolioWealth?: Record<string, ActualPair>;
  rankWeightSensitivity?: { portfolio: Record<string, ScoredPortfolio>;
    pairedPortfolioWealth?: Record<string, Pair> | null; actualCoveragePortfolioWealth?: Record<string, ActualPair> | null };
};
export type ReviewReceipt = Omit<BaseReceipt, "result"> & { result: ReviewResult };
type CheckpointReceipt = ReviewReceipt;
const currentCheckpoints = (receipts: ReviewReceipt[]) => currentBaseCheckpoints(receipts) as Map<1 | 3 | 5 | 7, ReviewReceipt>;
const fundamentalSizes = ["large", "mid", "small", "unclassified"] as const;
type FundamentalSize = typeof fundamentalSizes[number];
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const annualize = (growth: number, years: number) => 100 * (growth ** (1 / years) - 1);
const yearsBetween = (start: string, end: string) => (Date.parse(end) - Date.parse(start)) / (365.2425 * 86_400_000);

type ReviewCohort = {
  quarter: ProspectiveQuarter; digest: string; model: string; prior: string;
  checkpoints: CheckpointReceipt[]; investigateDrift: boolean | null;
  rosterDefinition?: "public-six-fund";
  rankingIssuerIds?: Record<string, string[]>;
};

function disjointWindows<T extends { fromAt: string; throughAt: string }>(cohorts: T[]) {
  let priorEnd = -Infinity;
  return cohorts.toSorted((a, b) => Date.parse(a.throughAt) - Date.parse(b.throughAt) ||
    Date.parse(a.fromAt) - Date.parse(b.fromAt)).filter(({ fromAt, throughAt }) => {
    if (Date.parse(fromAt) <= priorEnd) return false;
    priorEnd = Date.parse(throughAt);
    return true;
  });
}

function average<T>(rows: T[], value: (row: T) => number) {
  return rows.length ? rows.reduce((sum, row) => sum + value(row), 0) / rows.length : null;
}

function disjointAverageRange<T extends { fromAt: string; throughAt: string }>(cohorts: T[], value: (row: T) => number) {
  const windows = cohorts.map((row) => ({ from: Date.parse(row.fromAt), through: Date.parse(row.throughAt), effect: value(row) }))
    .sort((a, b) => a.through - b.through || a.from - b.from);
  // For each prefix, retain the largest disjoint cohort count and the extreme sums at that count.
  const best = [{ count: 0, low: 0, high: 0 }];
  for (const [index, window] of windows.entries()) {
    const compatible = windows.findLastIndex(({ through }, earlier) => earlier < index && through < window.from);
    const previous = best[compatible + 1];
    const include = { count: previous.count + 1, low: previous.low + window.effect, high: previous.high + window.effect };
    const exclude = best[index];
    best.push(include.count > exclude.count ? include : include.count < exclude.count ? exclude :
      { count: include.count, low: Math.min(include.low, exclude.low), high: Math.max(include.high, exclude.high) });
  }
  const { count, low, high } = best.at(-1)!;
  return { cohorts: count, low: count ? low / count : null, high: count ? high / count : null };
}

type ReturnCalibration = NonNullable<NonNullable<CheckpointReceipt["result"]["shareholderReturns"]>["calibration"]>["publishedEquity"];

function summarizeReturnCalibration(rows: { fromAt: string; throughAt: string; calibration: ReturnCalibration }[],
  minimumMaturedCohorts: number) {
  const sampled = rows.filter(({ calibration }) => calibration.commonSampleSecurities > 0);
  if (!sampled.length) return null;
  const observed = sampled.filter(({ calibration }) => calibration.unresolvedSecurities < calibration.commonSampleSecurities);
  const disjointObserved = disjointWindows(observed);
  const keys = Object.keys(sampled[0].calibration.comparisons) as (keyof ReturnCalibration["comparisons"])[];
  const comparisons = Object.fromEntries(keys.map((key) => {
    const cohorts = sampled.flatMap(({ fromAt, throughAt, calibration }) => {
      const bounds = calibration.comparisons[key]?.fullSampleMaeDifferenceBoundsPctPoints;
      return bounds ? [{ fromAt, throughAt, ...bounds }] : [];
    });
    const lower = disjointAverageRange(cohorts, (row) => row.lower);
    const upper = disjointAverageRange(cohorts, (row) => row.upper);
    return [key, {
      cohortsWithBounds: cohorts.length,
      averageMaeDifferenceBoundsPctPoints: { lower: average(cohorts, (row) => row.lower), upper: average(cohorts, (row) => row.upper) },
      disjointAverageMaeDifferenceBoundsPctPoints: { cohorts: lower.cohorts, lower: lower.low, upper: upper.high },
    }];
  }));
  return {
    weighting: "equal-cohort",
    cohortsWithCommonForecasts: sampled.length,
    cohortsWithObservedCommonReturns: observed.length,
    fullyObservedCohorts: observed.filter(({ calibration }) => calibration.unresolvedSecurities === 0).length,
    disjointCohortsWithObservedCommonReturns: disjointObserved.length,
    minimumMaturedCohorts,
    status: observed.length < minimumMaturedCohorts ? "below-monitoring-floor" : "descriptive-cohort-comparison",
    comparisons,
  };
}



function rankingConcentration(candidate: ScoredPortfolio, reference: ScoredPortfolio, years: number) {
  const describe = (portfolio: ScoredPortfolio) => ({
    intendedPositions: portfolio.intended, observedWeight: portfolio.observedWeight,
    unresolvedWeight: portfolio.unresolvedWeight, medianStockWealth: portfolio.medianStockWealth,
    realizedStockWealthQuantiles: portfolio.realizedStockWealthQuantiles,
    terminalNetWealthWithoutTopWinner: portfolio.leaveOneWinnerOut,
  });
  const withoutWinner = candidate.leaveOneWinnerOut;
  return {
    candidate: describe(candidate), reference: describe(reference),
    annualizedDifferenceWithoutCandidateWinner: finite(candidate.net) && finite(withoutWinner) && finite(reference.net)
      ? annualize(withoutWinner, years) - annualize(reference.net, years) : null,
  };
}

type PublicPortfolioObservation<Series, Evidence> = {
  series: Series; quarter: string; fromAt: string; throughAt: string;
  difference: number | null; issuers: string[] | null; evidence: Evidence;
};

function publicIssuerOverlap(rows: { issuers: string[] | null }[]) {
  const identified = rows.flatMap(({ issuers }) => issuers ? [issuers] : []);
  const appearances = Map.groupBy(identified.flat(), (issuer) => issuer);
  return { identifiedCohorts: identified.length, distinctIssuers: appearances.size,
    repeatedIssuers: [...appearances.values()].filter((found) => found.length > 1).length };
}

function summarizePublicPortfolioObservations<Series extends object, Evidence extends object>(
  observations: PublicPortfolioObservation<Series, Evidence>[], minimumMaturedCohorts: number,
) {
  return [...Map.groupBy(observations, ({ series }) => JSON.stringify(series)).values()].map((rows) => {
    const measured = rows.flatMap((row) => row.difference === null ? [] : [{ ...row, difference: row.difference }]);
    const disjoint = disjointWindows(measured);
    return { ...rows[0].series, measure: "annualized-return-pct-points", comparedCohorts: rows.length,
      measuredCohorts: measured.length, minimumMaturedCohorts,
      status: measured.length < minimumMaturedCohorts ? "below-monitoring-floor" : "descriptive-cohort-comparison",
      averageDifference: average(measured, ({ difference }) => difference),
      disjointAverageDifference: average(disjoint, ({ difference }) => difference),
      disjointCohorts: disjoint.map(({ quarter }) => quarter),
      disjointAverageRange: disjointAverageRange(measured, ({ difference }) => difference),
      issuerOverlap: publicIssuerOverlap(measured), disjointIssuerOverlap: publicIssuerOverlap(disjoint),
      cohortDifferences: rows.map(({ quarter, fromAt, throughAt, difference, evidence }) =>
        ({ quarter, fromAt, throughAt, annualizedDifference: difference, ...evidence })),
    };
  });
}

function publicRankingReview(checkpoints: {
  quarter: ProspectiveQuarter; measured: CheckpointReceipt["result"]; rankingIssuerIds?: ReviewCohort["rankingIssuerIds"];
}[], minimumMaturedCohorts: number) {
  const observations = checkpoints.flatMap(({ quarter, measured, rankingIssuerIds }) => {
    const exit = measured.dates.execution;
    if (!exit || !measured.portfolio) return [];
    const years = yearsBetween(quarter.entry.date, exit.date);
    const variants = [{ weighting: "registered", portfolio: measured.portfolio, paired: measured.pairedPortfolioWealth,
      actual: measured.actualCoveragePortfolioWealth }];
    if (measured.rankWeightSensitivity) {
      const alternative = measured.rankWeightSensitivity;
      variants.push({ weighting: "rank-weighted", portfolio: { ...measured.portfolio, ...alternative.portfolio },
        paired: alternative.pairedPortfolioWealth ?? undefined, actual: alternative.actualCoveragePortfolioWealth ?? undefined });
    }
    return variants.flatMap(({ weighting, portfolio, paired, actual }) => {
      const portfolioContexts = new Map<string, { group: string; coverage: string }>();
      const window = { quarter: quarter.id, fromAt: quarter.entry.closeAt, throughAt: exit.closeAt };
      const observation = (group: string, coverage: string, target: string, left: string, right: string,
        bounds: unknown) => {
        portfolioContexts.set(left, { group, coverage });
        portfolioContexts.set(right, { group, coverage });
        const leftPortfolio = portfolio[left];
        const rightPortfolio = portfolio[right];
        if (!leftPortfolio?.intended || !rightPortfolio?.intended) return [];
        const leftNet = leftPortfolio.net;
        const rightNet = rightPortfolio.net;
        const difference = finite(leftNet) && finite(rightNet) ? annualize(leftNet, years) - annualize(rightNet, years) : null;
        const issuers = rankingIssuerIds?.[left] && rankingIssuerIds?.[right] ?
          [...new Set([...rankingIssuerIds[left], ...rankingIssuerIds[right]])] : null;
        return [{ series: { group, coverage, target, weighting }, ...window, difference, issuers,
          evidence: { terminalNetWealthBounds: bounds, concentration: rankingConcentration(leftPortfolio, rightPortfolio, years) } }];
      };
      const rankings = [
        ...Object.entries(paired ?? {}).flatMap(([group, comparison]) => {
          const { candidate, reference, equalWeight, matchedIncumbent, research } = comparison;
          if (research) {
            return observation(research.group, "matched", research.target, candidate, reference, comparison.terminalCandidateMinusReference);
          }
          return [
            ...observation(group, "matched", "checkout-minus-cash-yield", candidate, reference, comparison.terminalCandidateMinusReference),
            ...(equalWeight ? [
              ...observation(group, "matched", "checkout-minus-equal-weight", candidate, equalWeight, comparison.terminalCandidateMinusEqualWeight ?? null),
              ...observation(group, "matched", "cash-yield-minus-equal-weight", reference, equalWeight, comparison.terminalReferenceMinusEqualWeight ?? null),
            ] : []),
            ...(matchedIncumbent ? observation(group, "matched", "checkout-minus-incumbent",
              matchedIncumbent.checkout, matchedIncumbent.incumbent, matchedIncumbent.terminalCheckoutMinusIncumbent) : []),
          ];
        }),
        ...Object.entries(actual ?? {}).flatMap(([group, comparison]) => {
          const { checkout, incumbent, cashYield } = comparison;
          return [
            ...observation(group, "actual", "checkout-minus-incumbent", checkout, incumbent, comparison.terminalCheckoutMinusIncumbent),
            ...observation(group, "actual", "checkout-minus-cash-yield", checkout, cashYield, comparison.terminalCheckoutMinusCashYield),
            ...observation(group, "actual", "incumbent-minus-cash-yield", incumbent, cashYield, comparison.terminalIncumbentMinusCashYield),
          ];
        }),
      ];
      const benchmarks = [...portfolioContexts].flatMap(([name, context]) => {
        const scored = portfolio[name];
        if (!scored?.intended || (weighting === "rank-weighted" && !Object.hasOwn(measured.rankWeightSensitivity!.portfolio, name))) return [];
        return (["broad", "size"] as const).map((benchmark) => {
          const growth = scored[benchmark];
          const annualizedBenchmark = finite(growth) ? annualize(growth, years) : null;
          const difference = finite(scored.net) && annualizedBenchmark !== null ? annualize(scored.net, years) - annualizedBenchmark : null;
          const lower = scored.net ?? scored.minimumTerminalNetWealth ?? scored.documentedNetBounds?.lower ?? scored.knownNetContribution;
          const upper = scored.net ?? scored.documentedNetBounds?.upper ?? null;
          return { series: { ...context, portfolio: name, benchmark, weighting }, ...window, difference,
            issuers: rankingIssuerIds?.[name] ?? null, evidence: {
              benchmarkGrowth: growth,
              benchmarkCoveredWeight: scored.benchmarkCoverage[benchmark === "broad" ? "broadWeight" : "sizeWeight"],
              unresolvedPortfolioWeight: scored.unresolvedWeight,
              annualizedExcessBounds: annualizedBenchmark === null ? null : {
                lower: annualize(lower, years) - annualizedBenchmark,
                upper: upper === null ? null : annualize(upper, years) - annualizedBenchmark,
              },
              requiredMeanUnresolvedWealthToTie: !finite(growth) || scored.unresolvedWeight === 0 ? null :
                (growth - scored.knownNetContribution) / scored.unresolvedWeight,
            } };
        });
      });
      return [{ rankings, benchmarks }];
    });
  });
  return {
    rankings: summarizePublicPortfolioObservations(observations.flatMap(({ rankings }) => rankings), minimumMaturedCohorts),
    benchmarks: summarizePublicPortfolioObservations(observations.flatMap(({ benchmarks }) => benchmarks), minimumMaturedCohorts)
      .map((summary) => ({ ...summary,
        completeBenchmarkCohorts: summary.cohortDifferences.filter(({ benchmarkGrowth }) => benchmarkGrowth !== null).length,
        completePortfolioCohorts: summary.cohortDifferences.filter(({ unresolvedPortfolioWeight }) => unresolvedPortfolioWeight === 0).length,
      })),
  };
}

export function sameIssuerCashHorizons(oneYear: CheckpointReceipt | undefined, threeYears: CheckpointReceipt | undefined) {
  if (!oneYear?.result.fundamentalsBySize || !threeYears?.result.fundamentalsBySize ||
      oneYear.result.horizon !== 1 || threeYears.result.horizon !== 3 || oneYear.quarter !== threeYears.quarter ||
      oneYear.decisionManifestSha256 !== threeYears.decisionManifestSha256 || oneYear.entrySha256 !== threeYears.entrySha256) return null;
  const first = oneYear.result.fundamentalsBySize;
  const third = threeYears.result.fundamentalsBySize;
  const bySize = Object.fromEntries(fundamentalSizes.map((size) => {
    const left = first[size]?.cashFlowPerShare.issuerErrors ?? [];
    const right = third[size]?.cashFlowPerShare.issuerErrors ?? [];
    const leftIds = new Set(left.map(({ issuerId }) => issuerId));
    const rightIds = new Set(right.map(({ issuerId }) => issuerId));
    const commonLeft = left.filter(({ issuerId }) => rightIds.has(issuerId));
    const commonRight = right.filter(({ issuerId }) => leftIds.has(issuerId));
    const mae = (matched: typeof left) => ({ incumbent: average(matched, (row) => row.incumbent),
      checkout: average(matched, (row) => row.checkout), persistence: average(matched, (row) => row.primary),
      normalized: average(matched, (row) => row.normalized) });
    return [size, { oneYearPairedIssuers: leftIds.size, threeYearPairedIssuers: rightIds.size,
      commonPairedIssuers: commonLeft.length, oneYearMae: mae(commonLeft), threeYearMae: mae(commonRight) }];
  }));
  return { quarter: oneYear.quarter, decisionManifestSha256: oneYear.decisionManifestSha256,
    entrySha256: oneYear.entrySha256, oneYearEvidenceSha256: oneYear.evidenceSha256,
    threeYearEvidenceSha256: threeYears.evidenceSha256, measure: "issuer-weighted-mae-pct-of-formation-revenue-per-share", bySize };
}

function issuerSensitivity(cohorts: Summary[]) {
  const withIdentities = cohorts.filter((cohort) => Array.isArray(cohort.issuerErrors));
  if (!withIdentities.length) return null;
  const issuerFormations = withIdentities.flatMap(({ issuerErrors }) => issuerErrors);
  const grouped = [...Map.groupBy(issuerFormations, ({ issuerId }) => issuerId).values()];
  // Scoring averages securities within each issuer and formation. Here each
  // issuer averages its formation scores and contributes once to the review.
  const errors = grouped.map((issuer) => ({
    incumbent: average(issuer, (row) => row.incumbent)!,
    checkout: average(issuer, (row) => row.checkout)!,
    primary: average(issuer, (row) => row.primary)!,
    normalized: average(issuer, (row) => row.normalized)!,
  }));
  const differences = errors.map(({ incumbent, checkout }) => checkout - incumbent);
  const total = differences.reduce((sum, value) => sum + value, 0);
  const identified = issuerFormations.reduce((sum, row) => sum + row.observations, 0);
  const paired = withIdentities.reduce((sum, row) => sum + row.paired, 0);
  const leaveOneIssuerOut = differences.length > 1 ? {
    lower: (total - Math.max(...differences)) / (differences.length - 1),
    upper: (total - Math.min(...differences)) / (differences.length - 1),
  } : null;
  const control = (key: "primary" | "normalized") => ({
    incumbentMinusControl: average(errors, (row) => row.incumbent - row[key]),
    checkoutMinusControl: average(errors, (row) => row.checkout - row[key]),
  });
  return {
    cohortsWithIssuerEvidence: withIdentities.length, issuers: grouped.length,
    repeatedIssuers: grouped.filter((issuer) => issuer.length > 1).length,
    identifiedPairedObservations: identified, unidentifiedPairedObservations: paired - identified,
    checkoutMinusIncumbent: average(differences, (value) => value), leaveOneIssuerOut,
    controls: { primary: control("primary"), normalized: control("normalized") },
  };
}

function benchmarkExcessBounds(portfolio: ScoredPortfolio | undefined, years: number) {
  const bounds = portfolio?.documentedNetBounds;
  if (!portfolio || !bounds) return null;
  const lower = annualize(bounds.lower, years);
  const upper = annualize(bounds.upper, years);
  const excess = (benchmark: number | null) => {
    if (!finite(benchmark)) return null;
    const reference = annualize(benchmark, years);
    return { lower: lower - reference, upper: upper - reference };
  };
  const broad = excess(portfolio.broad);
  const size = excess(portfolio.size);
  return broad || size ? { broad, size, unresolvedWeight: portfolio.unresolvedWeight } : null;
}

export function reviewMaturedCohorts(input: {
  cohorts: ReviewCohort[]; calendar: ResearchCalendar; now: number; minimumMaturedCohorts: number;
}) {
  const { calendar, now, minimumMaturedCohorts } = input;
  if (!Number.isFinite(now) || !Number.isSafeInteger(minimumMaturedCohorts) || minimumMaturedCohorts < 1) {
    throw new Error("Invalid quarterly review clock or minimum cohort count.");
  }
  const sorted = input.cohorts.toSorted((a, b) => a.quarter.decision.date.localeCompare(b.quarter.decision.date));
  const status = sorted.map((cohort) => {
    const heads = currentCheckpoints(cohort.checkpoints.filter(({ recordedAt }) => Date.parse(recordedAt) <= now));
    const horizons = ([1, 3, 5, 7] as const).map((horizon) => {
      let due: ReturnType<typeof checkpointSessions> | null = null;
      try {
        due = checkpointSessions(cohort.quarter, calendar, horizon);
      } catch (error) {
        if (!(error instanceof Error) || !/Exchange schedule does not cover|No scheduled session through/.test(error.message)) throw error;
      }
      const receipt = heads.get(horizon);
      if (receipt && receipt.decisionManifestSha256 !== cohort.digest) throw new Error("The checkpoint belongs to a different decision.");
      const end = due ? (due.execution ?? due.decision).closeAt : null;
      const staleCalendar = !!receipt && JSON.stringify(receipt.result.dates) !== JSON.stringify(due);
      const anyMeasured = !!receipt && (receipt.result.rows.some(({ actual, fromDecision, fromExecution }) =>
        actual && !actual.scopeChange && "revenue" in actual.reported &&
          (actual.reported.revenue !== null || actual.reported.cashFlowPerFormationShare !== null) ||
        fromDecision?.status === "observed" || fromExecution?.status === "observed") ||
        (receipt.result.futureFairValue?.outcomeCoverage.measured?.issuers ?? 0) > 0);
      return {
        horizon, due, receipt: receipt?.evidenceSha256 ?? null, outcome: staleCalendar ? null : receipt?.result ?? null,
        checkpoint: staleCalendar ? undefined : receipt,
        status: staleCalendar ? "calendar-reconciliation-required" : receipt ? anyMeasured ? "measured" : "evidence-incomplete" :
          !end ? "calendar-needed" : Date.parse(end) > now ? "awaiting-maturity" : "missing-evidence",
      };
    });
    return { ...cohort, horizons };
  });
  const report = [];
  for (const cohorts of Map.groupBy(status, (cohort) => JSON.stringify([cohort.prior, cohort.model, cohort.rosterDefinition])).values()) {
    const { prior: incumbent, model: checkout, rosterDefinition } = cohorts[0];
    for (const horizon of [1, 3, 5, 7] as const) {
      const checkpoints = cohorts.flatMap(({ quarter, horizons, rankingIssuerIds }) => {
        const measured = horizons.find((item) => item.horizon === horizon)?.outcome;
        return measured ? [{ quarter, measured, rankingIssuerIds }] : [];
      });
      const targets = ["revenue", "cash-flow-per-share", "published-equity-return", "modeled-shareholder-return",
        "fair-value-gap-wealth", "shareholder-irr-wealth"] as const;
      const summarizeTarget = (target: typeof targets[number], size?: FundamentalSize) => {
        const portfolioStrategy = target === "fair-value-gap-wealth" ? "fair-value-gap" :
          target === "shareholder-irr-wealth" ? "shareholder-irr" : null;
        const fundamental = target === "revenue" || target === "cash-flow-per-share";
        const measure = portfolioStrategy ? "annualized-return-pct-points" :
          fundamental ? "mae-pct-of-formation-scale" : "annualized-return-mae-pct-points";
        const primaryControl = portfolioStrategy ? "eligible-equal-weight" : fundamental ? "persistence" : "flat-10-percent";
        const normalizedControl = fundamental ? "normalized-fundamental" : "normalized-cash-yield";
        const fundamentals = (measured: CheckpointReceipt["result"]) =>
          size ? measured.fundamentalsBySize?.[size] : measured.fundamentals;
        const forecastSummary = (measured: CheckpointReceipt["result"]) =>
          target === "revenue" ? fundamentals(measured)?.revenue :
            target === "cash-flow-per-share" ? fundamentals(measured)?.cashFlowPerShare :
              target === "published-equity-return" ? measured.shareholderReturns?.publishedEquity : measured.shareholderReturns?.modeledShareholder;
        const calibrationFor = (measured: CheckpointReceipt["result"]) => target === "published-equity-return"
          ? measured.shareholderReturns?.calibration?.publishedEquity
          : target === "modeled-shareholder-return" ? measured.shareholderReturns?.calibration?.modeledShareholder : undefined;
        const returnCalibration = summarizeReturnCalibration(checkpoints.flatMap(({ quarter, measured }) => {
          const calibration = calibrationFor(measured);
          return calibration ? [{ fromAt: quarter.decision.closeAt, throughAt: measured.dates.decision.closeAt, calibration }] : [];
        }), minimumMaturedCohorts);
        const differences = checkpoints.flatMap(({ quarter, measured }) => {
          const from = portfolioStrategy ? quarter.entry : quarter.decision;
          const exit = portfolioStrategy ? measured.dates.execution : measured.dates.decision;
          if (!exit) return [];
          let before: number | null;
          let after: number | null;
          let primary: number | null;
          let normalized: number | null;
          let pairedObservations: number | null = null;
          let availableAt = Date.parse(exit.closeAt);
          if (portfolioStrategy) {
            const years = yearsBetween(from.date, exit.date);
            const value = (key: string) => {
              const net = measured.portfolio?.[key]?.net;
              return finite(net) ? annualize(net, years) : null;
            };
            before = value(`incumbent-${portfolioStrategy}`);
            after = value(`checkout-${portfolioStrategy}`);
            primary = value(primaryControl);
            normalized = value(normalizedControl);
          } else {
            const result = forecastSummary(measured);
            before = result?.incumbent?.mae ?? null;
            after = result?.checkout?.mae ?? null;
            primary = result?.controls?.primary?.mae ?? null;
            normalized = result?.controls?.normalized?.mae ?? null;
            pairedObservations = result?.paired ?? null;
            if (fundamental && result) {
              // The observation time bounds label availability for older summaries without filing clocks.
              availableAt = Math.max(availableAt, Date.parse(result.latestPairedAvailableAt ?? measured.observedAt));
            }
          }
          if (before === null || after === null) return [];
          const compareControl = (value: number | null) => value === null ? null : {
            incumbentMinusControl: before - value, checkoutMinusControl: after - value,
          };
          return [{
            quarter: quarter.id, from: from.date, through: exchangeDate(availableAt), difference: after - before,
            fromAt: from.closeAt, throughAt: new Date(availableAt).toISOString(),
            pairedObservations, controlDifferences: { primary: compareControl(primary), normalized: compareControl(normalized) },
          }];
        });
        const errorDrivers = target === "cash-flow-per-share" ? checkpoints.flatMap(({ quarter, measured }) => {
          const drivers = fundamentals(measured)?.cashFlowErrorDrivers;
          return drivers ? [{ quarter: quarter.id, ...drivers }] : [];
        }) : [];
        const forecastDiagnostics = portfolioStrategy ? [] : checkpoints.flatMap(({ quarter, measured }) => {
          const result = forecastSummary(measured);
          if (!result) return [];
          const { observedOutcomes, paired, incumbent, checkout, controls, coverage, controlsOnWithheld } = result;
          const calibration = calibrationFor(measured);
          return [{ quarter: quarter.id, observedOutcomes, paired, incumbent, checkout, coverage, controlsOnWithheld,
            controls: { [primaryControl]: controls?.primary ?? null, [normalizedControl]: controls?.normalized ?? null },
            ...(calibration ? { calibration } : {}) }];
        });
        const portfolioConcentration = portfolioStrategy ? checkpoints.flatMap(({ quarter, measured }) => {
          const exit = measured.dates.execution;
          const portfolios = measured.portfolio;
          const candidate = portfolios?.[`checkout-${portfolioStrategy}`];
          if (!exit || !portfolios || !candidate?.intended) return [];
          const years = yearsBetween(quarter.entry.date, exit.date);
          const references = Object.fromEntries([`incumbent-${portfolioStrategy}`, primaryControl, normalizedControl].flatMap((key) => {
            const reference = portfolios[key];
            return reference?.intended ? [[key, rankingConcentration(candidate, reference, years)] as const] : [];
          }));
          return [{ quarter: quarter.id, references }];
        }) : [];
        const disjoint = disjointWindows(differences);
        const statusFor = (count: number) => count < minimumMaturedCohorts ? "below-monitoring-floor" : "descriptive-cohort-comparison";
        const controls = (kind: "primary" | "normalized") => {
          const comparisons = differences.flatMap(({ controlDifferences, quarter, fromAt, throughAt }) => {
            const result = controlDifferences[kind];
            return result ? [{ quarter, fromAt, throughAt, ...result }] : [];
        });
          const selected = disjointWindows(comparisons);
          return {
            cohorts: comparisons.length, status: statusFor(comparisons.length),
            incumbentMinusControl: average(comparisons, (row) => row.incumbentMinusControl),
            checkoutMinusControl: average(comparisons, (row) => row.checkoutMinusControl),
            disjointIncumbentMinusControl: average(selected, (row) => row.incumbentMinusControl),
            disjointCheckoutMinusControl: average(selected, (row) => row.checkoutMinusControl),
            disjointIncumbentMinusControlRange: disjointAverageRange(comparisons, (row) => row.incumbentMinusControl),
            disjointCheckoutMinusControlRange: disjointAverageRange(comparisons, (row) => row.checkoutMinusControl),
            disjointCohorts: selected.map(({ quarter }) => quarter),
          };
        };
        return {
          target, measure, cohorts: differences.length, minimumMaturedCohorts, status: statusFor(differences.length),
          checkoutMinusIncumbent: average(differences, (row) => row.difference),
          disjointCheckoutMinusIncumbent: average(disjoint, (row) => row.difference),
          disjointCheckoutMinusIncumbentRange: disjointAverageRange(differences, (row) => row.difference),
          controls: { [primaryControl]: controls("primary"), [normalizedControl]: controls("normalized") },
          cohortDifferences: differences, disjointCohorts: disjoint.map(({ quarter }) => quarter),
          ...(errorDrivers.length ? { errorDrivers } : {}),
          ...(forecastDiagnostics.length ? { forecastDiagnostics } : {}),
          ...(returnCalibration ? { returnCalibration: {
            role: horizon === 5 ? "primary-five-year" : "horizon-sensitivity", ...returnCalibration,
          } } : {}),
          ...(portfolioConcentration.length ? { portfolioConcentration } : {}),
          issuerSensitivity: portfolioStrategy ? null : issuerSensitivity(checkpoints.flatMap(({ measured }) => {
            const result = forecastSummary(measured);
            return result?.paired ? [result] : [];
          })),
          benchmarkExcessBounds: portfolioStrategy ? checkpoints.flatMap(({ quarter, measured }) => {
            const exit = measured.dates.execution;
            if (!exit || !measured.portfolio) return [];
            const years = yearsBetween(quarter.entry.date, exit.date);
            const range = (id: string) => benchmarkExcessBounds(measured.portfolio?.[id], years);
            const incumbent = range(`incumbent-${portfolioStrategy}`);
            const checkout = range(`checkout-${portfolioStrategy}`);
            const normalizedCashYield = range(normalizedControl);
            const eligibleEqualWeight = range(primaryControl);
            return incumbent || checkout || normalizedCashYield || eligibleEqualWeight ?
              [{ quarter: quarter.id, incumbent, checkout, normalizedCashYield, eligibleEqualWeight }] : [];
          }) : [],
          terminalNetWealthDifferences: portfolioStrategy
            ? checkpoints.flatMap(({ quarter, measured }) => {
              const comparisons = measured.terminalNetWealthDifferences?.[portfolioStrategy];
              return comparisons?.checkoutMinusIncumbent ? [{ quarter: quarter.id, ...comparisons }] : [];
            }) : [],
        };
      };
      const cohortsWithSizeEvidence = checkpoints.filter(({ measured }) => measured.fundamentalsBySize).length;
      const { rankings: publicResearchRankings, benchmarks: publicBenchmarkComparisons } = publicRankingReview(checkpoints, minimumMaturedCohorts);
      const futureFairValue = reviewFrozenFutureFairValues(cohorts.flatMap(({ quarter, horizons }) => {
        const checkpoint = horizons.find((item) => item.horizon === horizon);
        return checkpoint?.status === "measured" && checkpoint.outcome?.futureFairValue
          ? [{ quarter: quarter.id, score: checkpoint.outcome.futureFairValue }] : [];
      }), minimumMaturedCohorts);
      report.push({ incumbent, checkout, horizon, targets: targets.map((target) => summarizeTarget(target)),
        ...(futureFairValue ? { futureFairValue } : {}),
        ...(rosterDefinition ? { rosterDefinition } : {}),
        ...(publicResearchRankings.length ? { publicResearchRankings } : {}),
        ...(publicBenchmarkComparisons.length ? { publicBenchmarkComparisons } : {}),
        ...(cohortsWithSizeEvidence ? { cohortsWithSizeEvidence, fundamentalsBySize: Object.fromEntries(fundamentalSizes.map((size) =>
          [size, [summarizeTarget("revenue", size), summarizeTarget("cash-flow-per-share", size)]])) } : {}) });
    }
  }
  const cashHorizonComparisons = status.flatMap(({ horizons }) => {
    const comparison = sameIssuerCashHorizons(horizons.find(({ horizon }) => horizon === 1)?.checkpoint,
      horizons.find(({ horizon }) => horizon === 3)?.checkpoint);
    return comparison ? [comparison] : [];
  });
  return {
    reviewedAt: new Date(now).toISOString(), minimumMaturedCohorts,
    cohortStatus: status.map(({ quarter, digest, model, prior, investigateDrift, horizons, rosterDefinition }) => ({
      quarter: quarter.id, decisionManifestSha256: digest, checkout: model, incumbent: prior, investigateDrift,
      ...(rosterDefinition ? { rosterDefinition } : {}),
      horizons: horizons.map(({ horizon, due, receipt, status }) => ({ horizon, due, receipt, status })),
    })),
    pairedEvidence: report,
    ...(cashHorizonComparisons.length ? { cashHorizonComparisons } : {}),
  };
}
