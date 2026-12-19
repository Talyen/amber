/**
 * Nuanced operating-company valuation engine (operating-nuanced-v2).
 *
 * Addresses structural limitations of the price-anchored v1 model:
 * - Uses EV/EBIT instead of Market Cap/EBIT when net debt is provided.
 * - Benchmarks multiples and growth against sector peers with smooth universe shrinkage.
 * - Normalizes single-period operating margins against multi-year history.
 * - Adjusts growth persistence for cash conversion (FCF / operating income).
 * - Includes the present value of projected cash dividends alongside terminal share price.
 * - Blends a bounded price-independent earnings-power anchor to reduce price circularity.
 * - Produces a fundamental bear/base/bull range and implied 5-year IRR.
 */

export type NuancedOperatingInput = {
  securityId: string;
  sector?: string;
  priceUsdPerShare: number;
  capitalizationUsd: number;
  /** Net debt in USD (total debt minus cash and equivalents; negative means net cash). Defaults to 0. */
  netDebtUsd?: number;
  /** Annualized current operating income (EBIT) in USD. */
  operatingIncomeUsd: number;
  /** Annualized current revenue in USD. */
  revenueUsd: number;
  /** Annualized diluted share count. */
  dilutedShares: number;
  /** Year-over-year log revenue growth. */
  revenueLogGrowth: number;
  /** Year-over-year log operating margin change. */
  marginLogGrowth: number;
  /** Year-over-year log diluted share count change (negative = buybacks). */
  dilutedShareLogGrowth?: number;
  /** Optional 3-to-5 year historical operating margins for cyclical normalization. */
  historicalOperatingMargins?: number[];
  /** Optional annualized True FCF or Free Cash Flow in USD for cash-conversion quality. */
  freeCashFlowUsd?: number;
  /** Optional annualized common cash dividend per share in USD. */
  dividendPerShareUsd?: number;
};

export type NuancedOperatingSettings = {
  hurdleRate: number;
  matureGrowth: number;
  taxRate: number;
  sectorShrinkagePeers: number;
  multipleReversionWeight: number;
  growthHalfLifeYears: number;
  maxRelativeLogGrowth: number;
  fundamentalAnchorWeight: number;
  marginOfSafety: number;
};

export const DEFAULT_NUANCED_OPERATING_SETTINGS: NuancedOperatingSettings = {
  hurdleRate: 0.10,
  matureGrowth: 0.03,
  taxRate: 0.21,
  sectorShrinkagePeers: 6,
  multipleReversionWeight: 0.50,
  growthHalfLifeYears: 2.5,
  maxRelativeLogGrowth: 0.25,
  fundamentalAnchorWeight: 0.25,
  marginOfSafety: 0.20,
};

export type NuancedOperatingEstimate = {
  securityId: string;
  modelVersion: "operating-nuanced-v2";
  fiveYearTarget: number;
  fairValue: number;
  entryCeiling: number;
  presentValueOfDistributions: number;
  presentValueOfTerminalPrice: number;
  impliedFiveYearIrr: number;
  fundamentalRange: {
    bear: number;
    base: number;
    bull: number;
  };
  diagnostics: {
    evToNormalizedEbit: number;
    peerEvToEbit: number;
    sectorWeight: number;
    normalizedOperatingMargin: number;
    cashConversionRatio: number | null;
    fundamentalAnchorPerShare: number;
  };
};

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function weightedMedian(pairs: Array<[number, number]>): number {
  const sorted = [...pairs].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const total = sorted.reduce((sum, [, weight]) => sum + weight, 0);
  const halfway = total / 2;
  let cumulative = 0;
  for (const [value, weight] of sorted) {
    cumulative += weight;
    if (cumulative >= halfway) return value;
  }
  return sorted[sorted.length - 1][0];
}

function normalizedMargin(row: NuancedOperatingInput): number {
  const currentMargin = row.operatingIncomeUsd / row.revenueUsd;
  const validHistory = (row.historicalOperatingMargins ?? []).filter(
    (m) => Number.isFinite(m) && m > 0 && m < 1,
  );
  if (validHistory.length < 2) return Math.max(0.05, currentMargin);
  const historicalMedian = median(validHistory);
  // Shrink current margin halfway toward multi-year median to dampen cyclical peaks/troughs.
  return Math.max(0.05, 0.5 * currentMargin + 0.5 * historicalMedian);
}

/** Solve for the annualized 5-year IRR given starting price, annual dividends, and year-5 terminal price. */
export function solveFiveYearIrr(
  startingPrice: number,
  annualDistributions: readonly number[],
  terminalPrice: number,
): number {
  if (!Number.isFinite(startingPrice) || startingPrice <= 0 || !Number.isFinite(terminalPrice) || terminalPrice <= 0) {
    return NaN;
  }
  const hasDistributions = annualDistributions.some((d) => d > 0);
  if (!hasDistributions) {
    return (terminalPrice / startingPrice) ** (1 / 5) - 1;
  }
  // Bisection on NPV(r) = sum(d_t / (1+r)^t) + terminal / (1+r)^5 - startingPrice = 0.
  let low = -0.80;
  let high = 2.50;
  for (let iter = 0; iter < 60; iter++) {
    const mid = (low + high) / 2;
    let npv = terminalPrice / (1 + mid) ** 5 - startingPrice;
    for (let t = 0; t < annualDistributions.length; t++) {
      npv += annualDistributions[t] / (1 + mid) ** (t + 1);
    }
    if (npv > 0) low = mid;
    else high = mid;
  }
  return (low + high) / 2;
}

export function valueNuancedOperatingUniverse(
  rows: NuancedOperatingInput[],
  settings: NuancedOperatingSettings = DEFAULT_NUANCED_OPERATING_SETTINGS,
): Map<string, NuancedOperatingEstimate> {
  const valid = rows.filter(
    (row) =>
      row.securityId &&
      Number.isFinite(row.priceUsdPerShare) && row.priceUsdPerShare > 0 &&
      Number.isFinite(row.capitalizationUsd) && row.capitalizationUsd > 0 &&
      Number.isFinite(row.revenueUsd) && row.revenueUsd > 0 &&
      Number.isFinite(row.operatingIncomeUsd) && row.operatingIncomeUsd > 0 &&
      Number.isFinite(row.dilutedShares) && row.dilutedShares > 0 &&
      Number.isFinite(row.revenueLogGrowth) &&
      Number.isFinite(row.marginLogGrowth),
  );
  if (!valid.length) return new Map();

  // Compute normalized EV/EBIT and growth metrics per issuer.
  const enriched = valid.map((row) => {
    const netDebt = Number.isFinite(row.netDebtUsd) ? row.netDebtUsd! : 0;
    const enterpriseValue = Math.max(row.capitalizationUsd * 0.25, row.capitalizationUsd + netDebt);
    const normMargin = normalizedMargin(row);
    const normalizedEbit = Math.max(row.revenueUsd * normMargin, row.revenueUsd * 0.05);
    const evToEbit = enterpriseValue / normalizedEbit;
    const shareGrowth = clamp(row.dilutedShareLogGrowth ?? 0, -0.35, 0.35);
    const cashConversion = row.freeCashFlowUsd !== undefined && Number.isFinite(row.freeCashFlowUsd)
      ? clamp(row.freeCashFlowUsd / row.operatingIncomeUsd, 0.2, 1.3)
      : null;
    return {
      row,
      netDebt,
      enterpriseValue,
      normMargin,
      normalizedEbit,
      evToEbit,
      logEvToEbit: Math.log(evToEbit),
      shareGrowth,
      cashConversion,
    };
  });

  // Universe-level cap-weighted centers.
  const totalWeight = enriched.reduce((sum, item) => sum + item.row.capitalizationUsd, 0);
  const universeLogMultiple = weightedMedian(enriched.map((i) => [i.logEvToEbit, i.row.capitalizationUsd]));
  const universeRevGrowth = enriched.reduce((s, i) => s + i.row.capitalizationUsd * i.row.revenueLogGrowth, 0) / totalWeight;
  const universeShareGrowth = weightedMedian(enriched.map((i) => [i.shareGrowth, i.row.capitalizationUsd]));

  // Sector-level centers for shrinkage.
  const bySector = new Map<string, typeof enriched>();
  for (const item of enriched) {
    if (!item.row.sector) continue;
    const list = bySector.get(item.row.sector) ?? [];
    list.push(item);
    bySector.set(item.row.sector, list);
  }

  const sectorCenters = new Map<string, { logMultiple: number; revGrowth: number; count: number }>();
  for (const [sector, members] of bySector) {
    const sectorWeight = members.reduce((s, m) => s + m.row.capitalizationUsd, 0);
    sectorCenters.set(sector, {
      logMultiple: weightedMedian(members.map((m) => [m.logEvToEbit, m.row.capitalizationUsd])),
      revGrowth: members.reduce((s, m) => s + m.row.capitalizationUsd * m.row.revenueLogGrowth, 0) / sectorWeight,
      count: members.length,
    });
  }

  const results = new Map<string, NuancedOperatingEstimate>();
  const {
    hurdleRate,
    matureGrowth,
    taxRate,
    sectorShrinkagePeers,
    multipleReversionWeight,
    growthHalfLifeYears,
    maxRelativeLogGrowth,
    fundamentalAnchorWeight,
    marginOfSafety,
  } = settings;

  for (const item of enriched) {
    const { row, netDebt, enterpriseValue, normMargin, normalizedEbit, evToEbit, logEvToEbit, shareGrowth, cashConversion } = item;
    const sectorInfo = row.sector ? sectorCenters.get(row.sector) : undefined;
    const sectorWeight = sectorInfo ? sectorInfo.count / (sectorInfo.count + sectorShrinkagePeers) : 0;

    const peerLogMultiple = sectorInfo
      ? sectorWeight * sectorInfo.logMultiple + (1 - sectorWeight) * universeLogMultiple
      : universeLogMultiple;
    const peerRevGrowth = sectorInfo
      ? sectorWeight * sectorInfo.revGrowth + (1 - sectorWeight) * universeRevGrowth
      : universeRevGrowth;

    // Cash conversion adjusts effective growth persistence (rewarding high-FCF compounders).
    const conversionMultiplier = cashConversion !== null ? 0.85 + 0.25 * cashConversion : 1.0;
    const effectiveHalfLife = clamp(growthHalfLifeYears * conversionMultiplier, 1.25, 4.0);
    const fade = 0.5 ** (1 / effectiveHalfLife);
    const duration = (1 - fade ** 5) / (1 - fade);

    const relativeRevGrowth = clamp(row.revenueLogGrowth - peerRevGrowth, -maxRelativeLogGrowth, maxRelativeLogGrowth);
    const relativeShareGrowth = shareGrowth - universeShareGrowth;

    // Project year-5 Enterprise Value using faded relative growth and sector-shrunk EV/EBIT reversion.
    const multipleReversionFactor = Math.exp(multipleReversionWeight * (peerLogMultiple - logEvToEbit));
    const projectedEv = enterpriseValue * (1 + hurdleRate) ** 5 * Math.exp(relativeRevGrowth * duration) * multipleReversionFactor;

    // Bridge Enterprise Value back to Equity Value per share, accounting for net debt and share-count drift.
    const projectedShares = row.dilutedShares * Math.exp(relativeShareGrowth * duration * 0.5);
    const projectedNetDebt = netDebt > 0 ? netDebt * 0.85 : netDebt;
    const evBasedFiveYearEquity = Math.max(row.capitalizationUsd * 0.15, projectedEv - projectedNetDebt);
    const evBasedTargetPerShare = evBasedFiveYearEquity / projectedShares;

    // Project interim cash dividends over 5 years.
    const startDiv = row.dividendPerShareUsd && row.dividendPerShareUsd > 0 ? row.dividendPerShareUsd : 0;
    const annualDistributions: number[] = [];
    let pvDistributions = 0;
    let runningDiv = startDiv;
    for (let year = 1; year <= 5; year++) {
      const annualGrowth = clamp(matureGrowth + relativeRevGrowth * fade ** (year - 1), -0.05, 0.20);
      runningDiv *= 1 + annualGrowth;
      annualDistributions.push(runningDiv);
      pvDistributions += runningDiv / (1 + hurdleRate) ** year;
    }

    const evBasedFairValue = evBasedTargetPerShare / (1 + hurdleRate) ** 5 + pvDistributions;

    // Price-independent fundamental earnings-power anchor (NOPAT capitalized at hurdle - matureGrowth, plus faded growth value).
    const nopat = normalizedEbit * (1 - taxRate);
    const growthPremiumFactor = Math.exp(clamp(relativeRevGrowth, -0.15, 0.20) * duration * 0.6);
    const anchorEnterpriseValue = (nopat / (hurdleRate - matureGrowth)) * growthPremiumFactor;
    const anchorEquityValue = Math.max(row.capitalizationUsd * 0.15, anchorEnterpriseValue - netDebt);
    const fundamentalAnchorPerShare = anchorEquityValue / row.dilutedShares;

    // Blend EV-based estimate with bounded fundamental anchor to dampen price-anchoring circularity.
    const fairValue = (1 - fundamentalAnchorWeight) * evBasedFairValue + fundamentalAnchorWeight * fundamentalAnchorPerShare;
    const pvTerminalPrice = Math.max(0.01, fairValue - pvDistributions);
    const fiveYearTarget = pvTerminalPrice * (1 + hurdleRate) ** 5;

    // Fundamental uncertainty band driven by growth/margin dispersion rather than hurdle-rate shifts alone.
    const history = (row.historicalOperatingMargins ?? []).filter((m) => Number.isFinite(m) && m > 0);
    const marginSpread = history.length >= 2
      ? clamp((Math.max(...history) - Math.min(...history)) / (2 * normMargin), 0.05, 0.35)
      : 0.15;
    const growthSpread = clamp(Math.abs(relativeRevGrowth) * 0.5 + 0.04, 0.05, 0.20);
    const totalDispersion = clamp(Math.hypot(marginSpread, growthSpread), 0.10, 0.40);
    const bear = fairValue * Math.exp(-totalDispersion);
    const bull = fairValue * Math.exp(totalDispersion);

    results.set(row.securityId, {
      securityId: row.securityId,
      modelVersion: "operating-nuanced-v2",
      fiveYearTarget,
      fairValue,
      entryCeiling: fairValue * (1 - marginOfSafety),
      presentValueOfDistributions: pvDistributions,
      presentValueOfTerminalPrice: pvTerminalPrice,
      impliedFiveYearIrr: solveFiveYearIrr(row.priceUsdPerShare, annualDistributions, fiveYearTarget),
      fundamentalRange: { bear, base: fairValue, bull },
      diagnostics: {
        evToNormalizedEbit: evToEbit,
        peerEvToEbit: Math.exp(peerLogMultiple),
        sectorWeight,
        normalizedOperatingMargin: normMargin,
        cashConversionRatio: cashConversion,
        fundamentalAnchorPerShare,
      },
    });
  }

  return results;
}
