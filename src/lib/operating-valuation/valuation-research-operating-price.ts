import assert from "node:assert/strict";
import { growthAtReasonablePrice, type GrowthInput, type GrowthRules, type PurchasedGrowth } from "./valuation-research-operating-price-growth.ts";
import { priceLead, type LeadInput, type LeadSettings } from "./valuation-research-operating-price-lead.ts";

export type FormationCompany = Omit<LeadInput & GrowthInput, "purchasedGrowth" | "comparablePeriods"> & {
  comparablePeriods: Record<"current" | "prior", { revenue: number; operatingIncome: number; days: number }> | null;
  forecastPeerContext: string;
  /** Log revenue growth without the sales a material acquisition added. */
  proFormaLogGrowth?: number;
};
export type FormationPriceInputs<T extends FormationCompany = FormationCompany> = {
  companies: T[];
  peerContexts: Record<string, { securities: string[] }>;
};
export type CappedRule = { growthWeight: number; adjustmentCapAsShareOfFormationPrice: number };
export type OperatingPriceSettings = { lead: LeadSettings; growth: GrowthRules; cap: CappedRule };
export type OperatingPriceForecast = { lead: number; growth: number | null; capped: number | null };

export function cappedOperatingPrice(lead: number | null, growth: number | null, price: number, rule: CappedRule) {
  if (lead === null || growth === null) return null;
  const limit = price * rule.adjustmentCapAsShareOfFormationPrice;
  return lead + Math.min(limit, Math.max(-limit, rule.growthWeight * (growth - lead)));
}

export function operatingPricePeerGroups<T extends FormationCompany>(formation: FormationPriceInputs<T>) {
  const companies = new Map(formation.companies.map(row => [row.securityId, row]));
  assert.equal(companies.size, formation.companies.length, "Duplicate security in dated valuation inputs.");
  const assigned = new Set<string>();
  const groups = Object.entries(formation.peerContexts).map(([context, { securities }]) => {
    const peers = securities.map(security => {
      const row = companies.get(security);
      assert.ok(row, `Unknown operating peer ${security} in ${context}.`);
      if (row.forecastPeerContext === context) assigned.add(security);
      return row;
    });
    return { context, peers };
  });
  assert.equal(assigned.size, companies.size, "A company is missing from its designated forecast peer context.");
  return groups;
}

/** Separate purchased growth from what the business would have reported without the deal. */
export function purchasedGrowth(row: FormationCompany): PurchasedGrowth | undefined {
  const { proFormaLogGrowth: organic, comparablePeriods: periods, signals } = row;
  if (organic === undefined || !periods || !signals) return undefined;
  const { current, prior } = periods;
  const sales = Math.max(0, Math.log((current.revenue / current.days) / (prior.revenue / prior.days)) - organic);
  const issued = Math.max(0, row.dilutedShareEvidence?.logShareGrowth ?? 0);
  return { sales, paidWithShares: Math.min(sales, issued), revenueSignal: Math.min(signals.revenueGrowth, organic) };
}

export function operatingPricesForPeers(companies: FormationCompany[], horizons: readonly number[],
  settings: OperatingPriceSettings): Map<string, OperatingPriceForecast[]> {
  const peers = companies.map(row => ({ ...row, purchasedGrowth: purchasedGrowth(row) }));
  const lead = priceLead(peers, horizons, settings.lead);
  const growth = growthAtReasonablePrice(peers, horizons, settings.growth);
  return new Map(peers.map(row => {
    const growthPrices = growth.get(row.securityId)!;
    return [row.securityId, lead.get(row.securityId)!.map((price, index) => ({
      lead: price,
      growth: growthPrices[index],
      capped: cappedOperatingPrice(price, growthPrices[index], row.priceUsdPerShare, settings.cap),
    }))];
  }));
}

export function operatingPriceForecasts(formation: FormationPriceInputs, horizons: readonly number[],
  settings: OperatingPriceSettings): Map<string, OperatingPriceForecast[]> {
  const selected = new Map<string, OperatingPriceForecast[]>();
  for (const { context, peers } of operatingPricePeerGroups(formation)) {
    const prices = operatingPricesForPeers(peers, horizons, settings);
    for (const row of peers) {
      if (row.forecastPeerContext === context) selected.set(row.securityId, prices.get(row.securityId)!);
    }
  }
  return selected;
}
