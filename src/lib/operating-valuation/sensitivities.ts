import { operatingPricesForPeers, type FormationCompany, type OperatingPriceSettings } from "./valuation-research-operating-price.ts";

type Period = { revenue: number; operatingIncome: number; days: number };
export type SensitivityCompany = FormationCompany & { ticker: string; issuerId: string; comparablePeriods: { current: Period; prior: Period } | null };
export const shocks = ["Flat sales per day", "Flat operating margin", "Flat diluted share count", "10% lower closing price"] as const;
function change(row: SensitivityCompany, shock: typeof shocks[number], terms: GrowthBounds) {
  const periods = row.comparablePeriods;
  const shares = row.dilutedShareEvidence;

  if (shock === "10% lower closing price") {
    row.priceUsdPerShare *= .9;
    row.capitalizationUsd *= .9;
  } else if (shock === "Flat diluted share count") {
    if (!shares) return false;
    shares.current = shares.prior;
    shares.logShareGrowth = 0;
  } else {
    if (!periods || !row.signals) return false;
    const { current, prior } = periods;
    const margin = (period: Period) => period.operatingIncome / period.revenue;
    if (shock === "Flat sales per day") {
      const observedMargin = margin(current);
      current.revenue = prior.revenue * current.days / prior.days;
      current.operatingIncome = current.revenue * observedMargin;
    } else {
      current.operatingIncome = current.revenue * margin(prior);
    }
    const bounded = (x: number) => Math.max(-terms.oneYearLogGrowthBound, Math.min(terms.oneYearLogGrowthBound, x));
    row.signals.revenueGrowth = bounded(Math.log((current.revenue / current.days) / (prior.revenue / prior.days)));
    row.signals.marginGrowth = bounded(Math.log(Math.max(terms.marginFloor, margin(current)) / Math.max(terms.marginFloor, margin(prior))));
  }
  return true;
}

type GrowthBounds = { oneYearLogGrowthBound: number; marginFloor: number };
export type SensitivityEffect = { assumption: string; changeUsdPerShare: number };

export function operatingSensitivityEffects(company: SensitivityCompany, peers: FormationCompany[], target: number,
  discount: number, settings: OperatingPriceSettings, terms: GrowthBounds): SensitivityEffect[] {
  return shocks.flatMap(assumption => {
    const changed = structuredClone(company);
    if (!change(changed, assumption, terms)) return [];
    const inputs = peers.map(row => row.securityId === company.securityId ? changed : row);
    const [estimate] = operatingPricesForPeers(inputs, [5], settings).get(company.securityId)!;
    return [{ assumption, changeUsdPerShare: ((estimate.capped ?? estimate.lead) - target) / discount }];
  }).sort((a, b) => Math.abs(b.changeUsdPerShare) - Math.abs(a.changeUsdPerShare));
}
