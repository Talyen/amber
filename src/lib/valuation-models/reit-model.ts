import { solveFiveYearIrr } from "../operating-valuation/nuanced-operating-model.ts";

/**
 * AFFO / FFO-per-share valuation model for equity REITs.
 * Reconciles interim dividend distributions and year-five terminal value per share.
 */
export type ReitValuationInput = {
  /** Annualized FFO or AFFO per diluted share in USD. */
  ffoPerShare: number;
  /** Recent annual FFO per share growth rate (e.g., 0.05 for 5%). */
  ffoGrowthRate: number;
  /** Fraction of FFO paid as common cash dividends (0.5 to 1.0 typical for REITs). */
  dividendPayoutRatio: number;
  /** Optional Net Debt / EBITDA or Net Debt / FFO leverage indicator for terminal multiple risk adjustment. */
  netDebtToFfo?: number;
  /** Optional current share price for implied 5-year IRR calculation. */
  currentPricePerShare?: number;
  /** Optional hurdle rate (default 0.095 for income-heavy real estate equities). */
  hurdleRate?: number;
};

export type ReitValuationEstimate = {
  method: "reit-ffo-v1";
  fiveYearTarget: number;
  fairValue: number;
  entryCeiling: number;
  presentValueOfDistributions: number;
  presentValueOfTerminalPrice: number;
  projectedFfoPerShare: number;
  projectedDistributionsPerShare: number[];
  terminalFfoMultiple: number;
  hurdleRate: number;
  impliedFiveYearIrr: number | null;
};

const DEFAULT_HURDLE = 0.095;
const TERMINAL_GROWTH = 0.025;

export function valueReit(input: ReitValuationInput): ReitValuationEstimate | null {
  const {
    ffoPerShare,
    ffoGrowthRate,
    dividendPayoutRatio,
    netDebtToFfo = 5.5,
    currentPricePerShare,
    hurdleRate = DEFAULT_HURDLE,
  } = input;

  if (!Number.isFinite(ffoPerShare) || ffoPerShare <= 0 ||
      !Number.isFinite(ffoGrowthRate) ||
      !Number.isFinite(dividendPayoutRatio) || dividendPayoutRatio < 0 || dividendPayoutRatio > 1.25 ||
      !Number.isFinite(netDebtToFfo) || netDebtToFfo < 0 ||
      !Number.isFinite(hurdleRate) || hurdleRate <= TERMINAL_GROWTH + 0.01) {
    return null;
  }

  const boundedGrowth = Math.max(-0.05, Math.min(0.14, ffoGrowthRate));
  // Cap effective cash payout at 95% of FFO so unsustainable payouts do not inflate value.
  const effectivePayout = Math.min(0.95, Math.max(0, dividendPayoutRatio));

  let ffo = ffoPerShare;
  let pvDistributions = 0;
  const projectedDistributionsPerShare: number[] = [];

  for (let year = 1; year <= 5; year++) {
    const stepGrowth = boundedGrowth + (TERMINAL_GROWTH - boundedGrowth) * ((year - 1) / 5);
    ffo *= 1 + stepGrowth;
    const dividend = ffo * effectivePayout;
    projectedDistributionsPerShare.push(dividend);
    pvDistributions += dividend / (1 + hurdleRate) ** year;
  }

  // Gordon-style terminal FFO multiple with a modest leverage penalty above 6x Net Debt / FFO.
  const leveragePenalty = Math.max(0, Math.min(0.025, (netDebtToFfo - 6) * 0.004));
  const terminalYield = hurdleRate + leveragePenalty - TERMINAL_GROWTH;
  const terminalFfoMultiple = Math.max(7, Math.min(22, effectivePayout / terminalYield));

  const fiveYearTarget = ffo * terminalFfoMultiple;
  const presentValueOfTerminalPrice = fiveYearTarget / (1 + hurdleRate) ** 5;
  const fairValue = presentValueOfTerminalPrice + pvDistributions;

  return {
    method: "reit-ffo-v1",
    fiveYearTarget,
    fairValue,
    entryCeiling: fairValue * 0.8,
    presentValueOfDistributions: pvDistributions,
    presentValueOfTerminalPrice,
    projectedFfoPerShare: ffo,
    projectedDistributionsPerShare,
    terminalFfoMultiple,
    hurdleRate,
    impliedFiveYearIrr: currentPricePerShare && currentPricePerShare > 0
      ? solveFiveYearIrr(currentPricePerShare, projectedDistributionsPerShare, fiveYearTarget)
      : null,
  };
}
