/** Recompute the dated issuer growth-scenario challenger for a peer universe. */

import { cappedOperatingPrice, type OperatingPriceForecast } from "./valuation-research-operating-price.ts";
import { operatingSignal, type GrowthInput } from "./valuation-research-operating-price-growth.ts";

type AnnualRecord = {
  start?: string;
  end: string;
  filed: string;
  accession: string;
  sales?: number;
};

export type GrowthScenarioInput = GrowthInput & {
  annualRecords: AnnualRecord[];
};

export type GrowthScenarioSettings = {
  growth: { minimumComparablePeers: number };
  economics: { maxRelativeOperatingLogGrowth: number; operatingGrowthHalfLifeYears: number };
  cap: { growthWeight: number; adjustmentCapAsShareOfFormationPrice: number };
};

export type GrowthScenarioEvidence = {
  annualSalesLogGrowth: number[];
  halfSpread: number;
  accessions: string[];
};

function salesEvidence(records: AnnualRecord[], day: string): GrowthScenarioEvidence | null {
  const history = records.slice(0, 3);
  if (history.length !== 3 || history.some(row => !row.sales || row.sales <= 0)) return null;
  if (history.some(row => row.filed >= day)) throw new Error("Annual scenario evidence must precede the formation date.");
  const millisecondsPerDay = 86_400_000;
  const periods = history.map(row => ({ start: Date.parse(`${row.start}T00:00:00Z`), end: Date.parse(`${row.end}T00:00:00Z`) }));
  if (periods.some(({ start, end }) => !Number.isFinite(start) || !Number.isFinite(end) || end < start) ||
      periods.slice(0, -1).some((newer, index) => newer.start - periods[index + 1].end !== millisecondsPerDay)) return null;
  const rates = history.map((row, i) => row.sales! / ((periods[i].end - periods[i].start) / millisecondsPerDay + 1));
  const growth = [Math.log(rates[0] / rates[1]), Math.log(rates[1] / rates[2])];
  return { annualSalesLogGrowth: growth, halfSpread: Math.abs(growth[0] - growth[1]) / 2,
    accessions: history.map(row => row.accession) };
}

/**
 * Evaluate all rows in one original peer universe. Baseline arrays follow the
 * horizon order and contain the previously computed lead and GARP prices.
 */
export function growthScenarios(
  rows: GrowthScenarioInput[],
  day: string,
  horizons: readonly number[],
  medianOperatingLogGrowth: number | null,
  baseline: ReadonlyMap<string, readonly OperatingPriceForecast[]>,
  settings: GrowthScenarioSettings,
) {
  const evidence = new Map(rows.flatMap(row => {
    if (operatingSignal(row) === null) return [];
    const item = salesEvidence(row.annualRecords, day);
    return item ? [[row.securityId, item] as const] : [];
  }));
  const enoughPeers = evidence.size >= settings.growth.minimumComparablePeers;
  const growthCap = settings.economics.maxRelativeOperatingLogGrowth;
  const fade = 0.5 ** (1 / settings.economics.operatingGrowthHalfLifeYears);
  const forecasts = new Map(rows.map(row => {
    const source = baseline.get(row.securityId);
    if (!source || source.length !== horizons.length) {
      throw new Error(`Missing horizon-matched scenario baseline for ${row.securityId}.`);
    }
    const relative = operatingSignal(row)?.growth ?? null;
    const item = evidence.get(row.securityId) ?? null;
    const clipped = relative === null || medianOperatingLogGrowth === null ? null :
      Math.min(growthCap, Math.max(-growthCap, relative - medianOperatingLogGrowth));
    const spread = clipped !== null && item && enoughPeers
      ? Math.min(item.halfSpread, growthCap - Math.abs(clipped)) : 0;
    const prices = horizons.map((years, index) => {
      const { lead, growth: garp } = source[index];
      if (clipped === null || lead === null || garp === null) return null;
      const duration = (1 - fade ** years) / (1 - fade);
      const scenario = spread ? garp * Math.cosh(spread * duration) : garp;
      return cappedOperatingPrice(lead, scenario, row.priceUsdPerShare, settings.cap);
    });
    return [row.securityId, { prices, salesScenarioEvidence: item, salesScenarioHalfSpread: spread }] as const;
  }));
  return { forecasts, comparablePeers: evidence.size, enoughPeers };
}
