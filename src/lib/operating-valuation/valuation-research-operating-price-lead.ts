/** Recompute the registered operating lead for one dated peer universe. */

import type { PurchasedGrowth } from "./valuation-research-operating-price-growth.ts";

export type LeadInput = {
  securityId: string;
  priceUsdPerShare: number;
  capitalizationUsd: number;
  comparablePeriods: { current: { revenue: number; operatingIncome: number; days: number } } | null;
  dilutedShareEvidence: { logShareGrowth: number } | null;
  signals: { revenueGrowth: number; marginGrowth: number } | null;
  purchasedGrowth?: PurchasedGrowth;
};

export type LeadSettings = {
  registration: {
    minimumOperatingMargin: number;
    maximumAbsoluteLogShareGrowth: number;
    maximumAbsoluteAnnualLogPriceAdjustment: number;
    maximumAbsoluteLogMultiplePremium: number;
    marginFade: number;
    priceMultipleFade: number;
    baseGrowth: number;
    upsideProtection: { twoSidedLogAdjustmentWeight: number };
  };
  pricedGrowth: {
    assumedAnnualGrowth: number;
    revenueWeight: number;
    marginWeight: number;
    annualPersistence: number;
    annualLogThreshold: number;
    valuationWeight: number;
    approach: "growthHurdle";
  };
  twoSidedPerShare: {
    upsideSalesWeight: number;
    downsideSalesWeight: number;
    marginWeight: number;
    persistence: number;
    salesThreshold: number;
    multipleReversionWeight: number;
    salesPremiumJustification: number;
    shareChangeWeight: number;
  };
};

function weightedMedian(values: Array<[number, number]>) {
  const sorted = values.toSorted((a, b) => a[0] - b[0] || a[1] - b[1]);
  const halfway = sorted.reduce((sum, [, weight]) => sum + weight, 0) / 2;
  let cumulative = 0;
  for (const [value, weight] of sorted) {
    cumulative += weight;
    if (cumulative >= halfway) return value;
  }
  throw new Error("The operating lead needs a positive-weight peer universe.");
}

function clamp(value: number, limit: number) {
  return Math.max(-limit, Math.min(limit, value));
}

/**
 * Rows are the complete ordered peer universe for one formation, including
 * companies that fail the final health screen. Select the matching periodic
 * or provisional universe before calling this function.
 */
export function priceLead(rows: LeadInput[], horizons: readonly number[], settings: LeadSettings): Map<string, number[]> {
  if (!rows.length || new Set(rows.map(row => row.securityId)).size !== rows.length ||
      rows.some(row => !Number.isFinite(row.priceUsdPerShare) || row.priceUsdPerShare <= 0 ||
        !Number.isFinite(row.capitalizationUsd) || row.capitalizationUsd <= 0)) {
    throw new Error("The operating lead needs distinct, positively priced, positive-capitalization peers.");
  }
  const { registration, pricedGrowth, twoSidedPerShare } = settings;
  const measured = rows.filter(row => row.signals !== null);
  const signalWeight = measured.reduce((sum, row) => sum + row.capitalizationUsd, 0);
  if (!signalWeight) throw new Error("The operating lead needs peer growth signals.");
  const center = {
    revenueGrowth: measured.reduce((sum, row) => sum + row.capitalizationUsd * row.signals!.revenueGrowth, 0) / signalWeight,
    marginGrowth: measured.reduce((sum, row) => sum + row.capitalizationUsd * row.signals!.marginGrowth, 0) / signalWeight,
  };
  const multiples = rows.flatMap(row => {
    if (!row.comparablePeriods) return [];
    const { revenue, operatingIncome, days } = row.comparablePeriods.current;
    const earnings = Math.max(operatingIncome, revenue * registration.minimumOperatingMargin) * 365.2425 / days;
    return [[Math.log(row.capitalizationUsd / earnings), row.capitalizationUsd] as [number, number]];
  });
  const multipleCenter = weightedMedian(multiples);
  const shareCenter = weightedMedian(rows.flatMap(row => row.dilutedShareEvidence
    ? [[clamp(row.dilutedShareEvidence.logShareGrowth, registration.maximumAbsoluteLogShareGrowth),
      row.capitalizationUsd] as [number, number]] : []));

  return new Map(rows.map(row => {
    const relativeRevenue = row.signals ? (row.purchasedGrowth?.revenueSignal ?? row.signals.revenueGrowth) - center.revenueGrowth : 0;
    const relativeMargin = row.signals ? row.signals.marginGrowth - center.marginGrowth : 0;
    const current = row.comparablePeriods?.current;
    const earnings = current
      ? Math.max(current.operatingIncome, current.revenue * registration.minimumOperatingMargin) * 365.2425 / current.days : null;
    const premium = earnings === null ? 0 : Math.log(row.capitalizationUsd / earnings) - multipleCenter;
    const relativeShares = row.dilutedShareEvidence
      ? clamp(row.dilutedShareEvidence.logShareGrowth - (row.purchasedGrowth?.paidWithShares ?? 0),
        registration.maximumAbsoluteLogShareGrowth) - shareCenter : 0;

    const forecasts = horizons.map(years => {
      const score = Math.max(0, pricedGrowth.revenueWeight * relativeRevenue +
        pricedGrowth.marginWeight * relativeMargin - pricedGrowth.annualLogThreshold);
      let pricedDuration = 0;
      for (let year = 0; year < years; year++) pricedDuration += pricedGrowth.annualPersistence ** year;
      const pricedPremium = pricedGrowth.valuationWeight * clamp(premium, 2);
      const pricedAdjustment = Math.max(0, score * pricedDuration - Math.max(0, pricedPremium));
      const priced = row.priceUsdPerShare * (1 + pricedGrowth.assumedAnnualGrowth) ** years * Math.exp(pricedAdjustment);
      const baseline = row.priceUsdPerShare * 1.1 ** years;
      if (priced > baseline) return priced;

      const annual = twoSidedPerShare.upsideSalesWeight * Math.max(0, relativeRevenue - twoSidedPerShare.salesThreshold) -
        twoSidedPerShare.downsideSalesWeight * Math.max(0, -relativeRevenue - twoSidedPerShare.salesThreshold);
      const duration = (1 - twoSidedPerShare.persistence ** years) / (1 - twoSidedPerShare.persistence);
      const volume = (annual - twoSidedPerShare.shareChangeWeight * relativeShares) * duration;
      const margin = relativeMargin * twoSidedPerShare.marginWeight * (1 - registration.marginFade ** years);
      const excess = premium - twoSidedPerShare.salesPremiumJustification * relativeRevenue;
      const rerate = -twoSidedPerShare.multipleReversionWeight *
        clamp(excess, registration.maximumAbsoluteLogMultiplePremium) * (1 - registration.priceMultipleFade ** years);
      const adjustment = clamp(volume + margin + rerate, registration.maximumAbsoluteAnnualLogPriceAdjustment * years);
      const twoSided = row.priceUsdPerShare * (1 + registration.baseGrowth) ** years * Math.exp(adjustment);
      return baseline * (twoSided / baseline) ** registration.upsideProtection.twoSidedLogAdjustmentWeight;
    });
    return [row.securityId, forecasts];
  }));
}
