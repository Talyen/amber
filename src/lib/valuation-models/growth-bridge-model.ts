import { solveFiveYearIrr } from "../operating-valuation/nuanced-operating-model.ts";

/**
 * Mature-margin / FCF-bridge valuation model for unprofitable high-growth companies
 * (e.g., scale SaaS / cloud infrastructure with negative GAAP EBIT but positive gross margin).
 *
 * Projects faded revenue over 5 years, bridges toward a gross-margin-bounded mature operating
 * margin, accounts for expected share dilution and net cash/debt, and reports an explicit
 * wider uncertainty band.
 */
export type GrowthBridgeInput = {
  /** Annualized revenue in USD. */
  revenueUsd: number;
  /** Trailing year-over-year revenue growth rate (e.g., 0.28 for 28%). */
  revenueGrowthRate: number;
  /** Gross margin (0 to 1, must be > 0.30 to support a credible operating-leverage bridge). */
  grossMargin: number;
  /** Current GAAP operating margin (may be negative). */
  currentOperatingMargin: number;
  /** Current diluted shares outstanding. */
  dilutedShares: number;
  /** Net debt in USD (negative for net cash). Defaults to 0. */
  netDebtUsd?: number;
  /** Annual share dilution rate (e.g., 0.03 for 3%/yr SBC dilution). Defaults to 0.03. */
  annualDilutionRate?: number;
  /** Optional current share price for implied 5-year IRR. */
  currentPricePerShare?: number;
};

export type GrowthBridgeEstimate = {
  method: "growth-bridge-v1";
  fiveYearTarget: number;
  fairValue: number;
  entryCeiling: number;
  projectedYearFiveRevenueUsd: number;
  targetYearFiveOperatingMargin: number;
  projectedYearFiveShares: number;
  hurdleRate: number;
  uncertaintyRange: {
    bear: number;
    base: number;
    bull: number;
  };
  impliedFiveYearIrr: number | null;
};

const HURDLE_RATE = 0.12; // Higher required return reflecting unprofitable execution risk.
const TAX_RATE = 0.21;
const MATURE_GROWTH = 0.04;

export function valueGrowthBridge(input: GrowthBridgeInput): GrowthBridgeEstimate | null {
  const {
    revenueUsd,
    revenueGrowthRate,
    grossMargin,
    currentOperatingMargin,
    dilutedShares,
    netDebtUsd = 0,
    annualDilutionRate = 0.03,
    currentPricePerShare,
  } = input;

  if (!Number.isFinite(revenueUsd) || revenueUsd <= 0 ||
      !Number.isFinite(revenueGrowthRate) || revenueGrowthRate <= 0.05 ||
      !Number.isFinite(grossMargin) || grossMargin <= 0.30 || grossMargin >= 0.98 ||
      !Number.isFinite(currentOperatingMargin) || currentOperatingMargin < -1.0 ||
      !Number.isFinite(dilutedShares) || dilutedShares <= 0 ||
      !Number.isFinite(netDebtUsd) ||
      !Number.isFinite(annualDilutionRate) || annualDilutionRate < -0.05 || annualDilutionRate > 0.15) {
    return null;
  }

  // Fade top-line growth from bounded starting growth toward a 10% year-5 exit growth rate.
  const startGrowth = Math.min(0.55, revenueGrowthRate);
  const exitGrowth = Math.min(startGrowth, 0.10);
  let revenue = revenueUsd;
  for (let year = 1; year <= 5; year++) {
    const rate = startGrowth + (exitGrowth - startGrowth) * ((year - 1) / 4);
    revenue *= 1 + rate;
  }

  // Cap mature operating margin at 35% of gross margin (e.g., 75% GM -> ~26% mature EBIT margin).
  const matureMarginCeiling = Math.min(0.32, Math.max(0.08, grossMargin * 0.35));
  const targetYearFiveOperatingMargin = Math.max(
    0.05,
    Math.min(matureMarginCeiling, currentOperatingMargin + 0.65 * (matureMarginCeiling - currentOperatingMargin)),
  );

  const projectedYearFiveShares = dilutedShares * (1 + annualDilutionRate) ** 5;

  const computeTarget = (margin: number, growthBonus: number) => {
    const yearFiveNopat = revenue * margin * (1 - TAX_RATE);
    // Exit EV/NOPAT multiple based on Gordon-style capitalization with a bounded growth premium.
    const exitMultiple = Math.max(10, Math.min(26, (1 + growthBonus) / (HURDLE_RATE - MATURE_GROWTH)));
    const exitEv = yearFiveNopat * exitMultiple;
    const exitEquity = Math.max(revenue * 0.5, exitEv - netDebtUsd);
    return exitEquity / projectedYearFiveShares;
  };

  const baseTarget = computeTarget(targetYearFiveOperatingMargin, 0.35);
  const bearTarget = computeTarget(Math.max(0.03, targetYearFiveOperatingMargin - 0.06), 0.10);
  const bullTarget = computeTarget(Math.min(matureMarginCeiling + 0.05, targetYearFiveOperatingMargin + 0.06), 0.60);

  const discountFactor = (1 + HURDLE_RATE) ** 5;
  const fairValue = baseTarget / discountFactor;

  return {
    method: "growth-bridge-v1",
    fiveYearTarget: baseTarget,
    fairValue,
    entryCeiling: fairValue * 0.75, // Wider 25% margin of safety for unprofitable issuers.
    projectedYearFiveRevenueUsd: revenue,
    targetYearFiveOperatingMargin,
    projectedYearFiveShares,
    hurdleRate: HURDLE_RATE,
    uncertaintyRange: {
      bear: bearTarget / discountFactor,
      base: fairValue,
      bull: bullTarget / discountFactor,
    },
    impliedFiveYearIrr: currentPricePerShare && currentPricePerShare > 0
      ? solveFiveYearIrr(currentPricePerShare, [], baseTarget)
      : null,
  };
}
