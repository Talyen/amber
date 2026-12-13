import type { OfficialValuation } from "./official-valuation.ts";
import { valueBank } from "./bank-valuation/model.ts";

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

export function largestEffect(effects: Estimate["sensitivityEffects"]) {
  return effects?.filter(e => Math.abs(e.changeUsdPerShare) >= .01)
    .sort((a,b) => Math.abs(b.changeUsdPerShare) - Math.abs(a.changeUsdPerShare))[0];
}
