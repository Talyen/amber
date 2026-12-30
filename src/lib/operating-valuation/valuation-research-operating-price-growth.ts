/** Rebuild the registered growth valuation from point-in-time operating inputs. */

/** Log growth that came from purchased sales, how much of it new shares paid for, and the revenue signal without it. */
export type PurchasedGrowth = { sales: number; paidWithShares: number; revenueSignal: number };

export type GrowthInput = {
  securityId: string;
  priceUsdPerShare: number;
  comparablePeriods: {
    current: { operatingIncome: number; days: number };
    prior: { operatingIncome: number; days: number };
  } | null;
  dilutedShareEvidence: { current: number; prior: number } | null;
  purchasedGrowth?: PurchasedGrowth;
};

export type GrowthRules = {
  marketPriceGrowth: number;
  medianMultipleLogWeight: number;
  operatingGrowthHalfLifeYears: number;
  maxRelativeOperatingLogGrowth: number;
};

type OperatingSignal = { growth: number; multiple: number };

export function median(values: number[]) {
  values.sort((left, right) => left - right);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

export function operatingSignal(row: GrowthInput): OperatingSignal | null {
  const periods = row.comparablePeriods;
  const shares = row.dilutedShareEvidence;
  if (!periods || !shares) return null;
  const rates = (["current", "prior"] as const).map(period => {
    const { operatingIncome, days } = periods[period];
    if (![operatingIncome, days, shares[period]].every(Number.isFinite) || days <= 0 || shares[period] <= 0) return null;
    return operatingIncome / days / shares[period] * 365.2425;
  });
  const [current, prior] = rates;
  if (current === null || prior === null || current <= 0 || prior <= 0) return null;
  return { growth: Math.log(current / prior), multiple: row.priceUsdPerShare / ((current + prior) / 2) };
}

export function growthAtReasonablePrice(
  rows: GrowthInput[], horizons: readonly number[], rules: GrowthRules,
): Map<string, (number | null)[]> {
  if (!Number.isFinite(rules.marketPriceGrowth) || rules.marketPriceGrowth <= -1 ||
      !Number.isFinite(rules.medianMultipleLogWeight) || !Number.isFinite(rules.operatingGrowthHalfLifeYears) ||
      rules.operatingGrowthHalfLifeYears <= 0 || !Number.isFinite(rules.maxRelativeOperatingLogGrowth) ||
      rules.maxRelativeOperatingLogGrowth < 0 || horizons.some(years => !Number.isFinite(years) || years <= 0)) {
    throw new Error("Invalid operating-growth valuation rules or horizons.");
  }
  const signals = new Map<string, OperatingSignal | null>();
  for (const row of rows) {
    if (!row.securityId || signals.has(row.securityId) || !Number.isFinite(row.priceUsdPerShare) || row.priceUsdPerShare <= 0) {
      throw new Error("Each growth input requires a unique security and a positive price.");
    }
    signals.set(row.securityId, operatingSignal(row));
  }
  const peers = [...signals.values()].filter((signal): signal is OperatingSignal => signal !== null);
  const peer = peers.length >= 8 ? {
    growth: median(peers.map(signal => signal.growth)),
    multiple: median(peers.map(signal => signal.multiple)),
  } : null;

  const fade = 0.5 ** (1 / rules.operatingGrowthHalfLifeYears);
  const result = new Map<string, (number | null)[]>();
  for (const row of rows) {
    const signal = signals.get(row.securityId);
    if (!signal || !peer) {
      result.set(row.securityId, horizons.map(() => null));
      continue;
    }
    const cap = rules.maxRelativeOperatingLogGrowth;
    // Shares issued for a deal already offset purchased earnings per share.
    const purchased = row.purchasedGrowth ? row.purchasedGrowth.sales - row.purchasedGrowth.paidWithShares : 0;
    const delta = Math.max(-cap, Math.min(cap, signal.growth - purchased - peer.growth));
    const multipleAdjustment = (peer.multiple / signal.multiple) ** rules.medianMultipleLogWeight;
    result.set(row.securityId, horizons.map(years => row.priceUsdPerShare *
      (1 + rules.marketPriceGrowth) ** years *
      Math.exp(delta * (1 - fade ** years) / (1 - fade)) * multipleAdjustment));
  }
  return result;
}
