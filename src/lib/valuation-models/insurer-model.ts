import { solveFiveYearIrr } from "../operating-valuation/nuanced-operating-model.ts";

/**
 * Residual-income valuation model for insurance and managed-care underwriters.
 * Projects book value per share (ex-AOCI when available), normalized ROE, underwriting
 * discipline via combined ratio, and shareholder distributions.
 */
export type InsurerValuationInput = {
  /** Common book value per share in USD (preferably ex-AOCI to filter bond mark-to-market noise). */
  bookValuePerShare: number;
  /** Normalized multi-year return on common equity. */
  normalizedReturnOnEquity: number;
  /** Fraction of earnings distributed via dividends (0 to 1). */
  payoutRatio: number;
  /** Optional multi-year average combined ratio (e.g., 0.94 means 6% underwriting margin; < 1.0 is profitable). */
  averageCombinedRatio?: number;
  /** Fraction of ROE spread over baseline that persists at year 5 (0 to 0.75, default 0.35). */
  franchiseRoePersistence?: number;
  /** Optional current share price for implied 5-year IRR calculation. */
  currentPricePerShare?: number;
};

export type InsurerValuationEstimate = {
  method: "insurer-roe-v1";
  fiveYearTarget: number;
  fairValue: number;
  entryCeiling: number;
  presentValueOfDistributions: number;
  presentValueOfTerminalPrice: number;
  projectedBookValuePerShare: number;
  projectedDistributionsPerShare: number[];
  terminalReturnOnEquity: number;
  terminalBookMultiple: number;
  hurdleRate: number;
  impliedFiveYearIrr: number | null;
};

const HURDLE_RATE = 0.10;
const TERMINAL_GROWTH = 0.035;
const BASE_TERMINAL_ROE = 0.115;

export function valueInsurer(input: InsurerValuationInput): InsurerValuationEstimate | null {
  const {
    bookValuePerShare,
    normalizedReturnOnEquity,
    payoutRatio,
    averageCombinedRatio,
    franchiseRoePersistence = 0.35,
    currentPricePerShare,
  } = input;

  if (!Number.isFinite(bookValuePerShare) || bookValuePerShare <= 0 ||
      !Number.isFinite(normalizedReturnOnEquity) ||
      !Number.isFinite(payoutRatio) || payoutRatio < 0 || payoutRatio > 1 ||
      !Number.isFinite(franchiseRoePersistence) || franchiseRoePersistence < 0 || franchiseRoePersistence > 0.75 ||
      (averageCombinedRatio !== undefined && (!Number.isFinite(averageCombinedRatio) || averageCombinedRatio <= 0.5 || averageCombinedRatio >= 1.5))) {
    return null;
  }

  // Reward disciplined underwriting (combined ratio < 0.98) and penalize chronic underwriting losses (> 1.00).
  const underwritingAdj = averageCombinedRatio !== undefined
    ? Math.max(-0.025, Math.min(0.02, (0.98 - averageCombinedRatio) * 0.25))
    : 0;

  const startingRoe = Math.min(0.26, Math.max(0.02, normalizedReturnOnEquity + underwritingAdj));
  const terminalReturnOnEquity = Math.min(
    0.18,
    Math.max(0.07, BASE_TERMINAL_ROE + franchiseRoePersistence * (startingRoe - BASE_TERMINAL_ROE)),
  );

  let book = bookValuePerShare;
  let pvDistributions = 0;
  const projectedDistributionsPerShare: number[] = [];

  for (let year = 1; year <= 5; year++) {
    const roe = startingRoe + (terminalReturnOnEquity - startingRoe) * ((year - 1) / 5);
    const earnings = book * roe;
    const distribution = Math.max(0, Math.min(earnings * payoutRatio, earnings - book * 0.03));
    projectedDistributionsPerShare.push(distribution);
    pvDistributions += distribution / (1 + HURDLE_RATE) ** year;
    book += earnings - distribution;
  }

  const terminalBookMultiple = Math.max(
    0.6,
    (terminalReturnOnEquity - TERMINAL_GROWTH) / (HURDLE_RATE - TERMINAL_GROWTH),
  );
  const fiveYearTarget = book * terminalBookMultiple;
  const presentValueOfTerminalPrice = fiveYearTarget / (1 + HURDLE_RATE) ** 5;
  const fairValue = presentValueOfTerminalPrice + pvDistributions;

  return {
    method: "insurer-roe-v1",
    fiveYearTarget,
    fairValue,
    entryCeiling: fairValue * 0.8,
    presentValueOfDistributions: pvDistributions,
    presentValueOfTerminalPrice,
    projectedBookValuePerShare: book,
    projectedDistributionsPerShare,
    terminalReturnOnEquity,
    terminalBookMultiple,
    hurdleRate: HURDLE_RATE,
    impliedFiveYearIrr: currentPricePerShare && currentPricePerShare > 0
      ? solveFiveYearIrr(currentPricePerShare, projectedDistributionsPerShare, fiveYearTarget)
      : null,
  };
}
