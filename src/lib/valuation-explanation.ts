import type { OfficialValuation } from "./official-valuation.ts";
import { valueBank } from "./bank-valuation/model.ts";
import { solveFiveYearIrr } from "./operating-valuation/nuanced-operating-model.ts";

type Estimate = Extract<OfficialValuation, { status: "valued" }>;

// Sensitivities hold the published forecast fixed and change just one input.
// For banks re-run the residual income model at the bounded starting return.
export function valuationRange(value: Estimate) {
  const bank = value.bank;
  const base = bank ? Math.max(0, Math.min(.25, bank.normalizedReturnOnTangibleEquity)) : value.hurdleRate;
  const rate = (delta: number) => bank ? Math.max(0, Math.min(.25, base + delta)) : base + delta;
  function scenario(input: number) {
    return bank
      ? valueBank({ ...bank, normalizedReturnOnTangibleEquity: input })?.fairValue
      : value.fiveYearTarget / (1 + input) ** 5;
  }
  const left = rate(bank ? -.02 : .02), right = rate(bank ? .02 : -.02);
  const low = scenario(left), high = scenario(right);
  if (low == null || high == null || low <= 0 || high <= low || value.fairValue < low - .01 || value.fairValue > high + .01) return null;
  return { low, high, left, right, base, variable: bank ? "starting return on tangible equity" : "annual discount rate" };
}

/** Annualized 5-year IRR implied by the comparison price, interim distributions (if any), and 5-year target. */
export function impliedFiveYearIrr(value: Estimate): number | null {
  const price = value.comparison.price;
  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(value.fiveYearTarget) || value.fiveYearTarget <= 0) {
    return null;
  }
  const distributions = value.bank?.projectedDistributionsPerShare ?? [];
  const irr = solveFiveYearIrr(price, distributions, value.fiveYearTarget);
  return Number.isFinite(irr) ? irr : null;
}

/**
 * Fundamental fair-value range derived from non-price business sensitivity shocks
 * (sales growth, operating margin, diluted share count).
 */
export function fundamentalRange(value: Estimate, effects?: Estimate["sensitivityEffects"]) {
  if (!effects?.length) return null;
  const fundamentalShocks = effects.filter(
    (item) =>
      !/closing price/i.test(item.assumption) &&
      Number.isFinite(item.changeUsdPerShare) &&
      Math.abs(item.changeUsdPerShare) >= 0.01,
  );
  if (!fundamentalShocks.length) return null;
  const spread = Math.hypot(...fundamentalShocks.map((item) => item.changeUsdPerShare));
  if (!Number.isFinite(spread) || spread < 0.01) return null;
  const low = Math.max(0.01, value.fairValue - spread);
  const high = value.fairValue + spread;
  if (high <= low) return null;
  return { low, base: value.fairValue, high, driverCount: fundamentalShocks.length };
}

export function largestEffect(effects: Estimate["sensitivityEffects"]) {
  return effects?.filter(e => Math.abs(e.changeUsdPerShare) >= .01)
    .sort((a,b) => Math.abs(b.changeUsdPerShare) - Math.abs(a.changeUsdPerShare))[0];
}
