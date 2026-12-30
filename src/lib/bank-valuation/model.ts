/**
 * Residual-income model for a deposit-taking bank's common shareholders.
 * Values and distributions are per current common share in USD.
 */
export type BankValuationInput = {
  tangibleBookPerShare: number;
  normalizedReturnOnTangibleEquity: number;
  payoutRatio: number;
  minimumCapitalGrowth?: number;
  /**
   * Fraction of the starting ROTCE spread over 11% that is left in year five (0 to 1). The spread keeps
   * fading at the same rate afterward. Omit it to replay books published before bank-equity-v3, which moved
   * every bank to 11% in a straight line.
   */
  franchiseRotcePersistence?: number;
  /** Through-the-cycle credit provision adjustment to starting ROTCE (-0.10 to 0.10, default 0). */
  creditProvisionAdjustment?: number;
  /** Share of total payout executed via share repurchases rather than cash dividends (0 to 1, default 0). */
  buybackShareOfPayout?: number;
  /** Starting market price per share used to model buyback accretion or dilution relative to TBV. */
  currentPricePerShare?: number;
};

export type BankValuationEstimate = {
  fiveYearTarget: number;
  fairValue: number;
  entryCeiling: number;
  presentValueOfDistributions: number;
  presentValueOfTerminalPrice: number;
  projectedTangibleBookPerShare: number;
  projectedDistributionsPerShare: number[];
  normalizedReturnOnTangibleEquity: number;
  payoutRatio: number;
  hurdleRate: number;
  terminalGrowth: number;
  minimumCapitalGrowth: number;
  /** Forecast ROTCE in year five. */
  terminalReturnOnTangibleEquity: number;
  franchiseRotcePersistence?: number;
};

const hurdleRate = 0.10;
const terminalGrowth = 0.03;
export const longRunReturnOnTangibleEquity = 0.11;
/** Measured on bank filings for 2012 to 2019. See research/valuation/bank-return-persistence-study.md. */
export const measuredRotcePersistence = 0.35;
const minTerminalReturnOnTangibleEquity = 0.06;
const maxTerminalReturnOnTangibleEquity = 0.18;

export function valueBank(input: BankValuationInput): BankValuationEstimate | null {
  const {
    tangibleBookPerShare,
    normalizedReturnOnTangibleEquity,
    payoutRatio,
    minimumCapitalGrowth = 0.03,
    franchiseRotcePersistence,
    creditProvisionAdjustment = 0,
    buybackShareOfPayout = 0,
    currentPricePerShare,
  } = input;
  if (!Number.isFinite(tangibleBookPerShare) || tangibleBookPerShare <= 0 ||
      !Number.isFinite(normalizedReturnOnTangibleEquity) ||
      !Number.isFinite(payoutRatio) || payoutRatio < 0 || payoutRatio > 1 ||
      !Number.isFinite(minimumCapitalGrowth) || minimumCapitalGrowth < 0 || minimumCapitalGrowth > 0.2 ||
      (franchiseRotcePersistence !== undefined && !(franchiseRotcePersistence >= 0 && franchiseRotcePersistence <= 1)) ||
      !Number.isFinite(creditProvisionAdjustment) || creditProvisionAdjustment < -0.1 || creditProvisionAdjustment > 0.1 ||
      !Number.isFinite(buybackShareOfPayout) || buybackShareOfPayout < 0 || buybackShareOfPayout > 1 ||
      (currentPricePerShare !== undefined && (!Number.isFinite(currentPricePerShare) || currentPricePerShare <= 0))) {
    return null;
  }
  // Bound the forecast to reduce dependence on one unusually strong or weak cycle.
  const startingReturn = Math.min(0.25, Math.max(0, normalizedReturnOnTangibleEquity + creditProvisionAdjustment));
  const startingSpread = startingReturn - longRunReturnOnTangibleEquity;
  const terminalReturnOnTangibleEquity = Math.min(
    maxTerminalReturnOnTangibleEquity,
    Math.max(minTerminalReturnOnTangibleEquity, longRunReturnOnTangibleEquity + (franchiseRotcePersistence ?? 0) * startingSpread),
  );
  const annualPersistence = (franchiseRotcePersistence ?? 0) ** (1 / 5);
  // A long-run bank earns 11% on capital growing 3%. The rest of the spread is worth less each year as it fades.
  const terminalMultiple = (longRunReturnOnTangibleEquity - terminalGrowth) / (hurdleRate - terminalGrowth) +
    (terminalReturnOnTangibleEquity - longRunReturnOnTangibleEquity) * annualPersistence /
      (1 + hurdleRate - (1 + terminalGrowth) * annualPersistence);
  const startMultiple = currentPricePerShare !== undefined ? currentPricePerShare / tangibleBookPerShare : null;

  let book = tangibleBookPerShare;
  let presentValueOfDistributions = 0;
  const projectedDistributionsPerShare: number[] = [];
  for (let year = 1; year <= 5; year++) {
    const returnOnEquity = longRunReturnOnTangibleEquity + startingSpread *
      (franchiseRotcePersistence === undefined ? 1 - (year - 1) / 5 : annualPersistence ** year);
    const earnings = book * returnOnEquity;
    // Retain enough earnings to fund the capital growth target when possible.
    const totalPayout = Math.max(0, Math.min(earnings * payoutRatio, earnings - book * minimumCapitalGrowth));
    const cashDividend = startMultiple !== null && buybackShareOfPayout > 0
      ? totalPayout * (1 - buybackShareOfPayout)
      : totalPayout;
    const buybackDollars = totalPayout - cashDividend;
    projectedDistributionsPerShare.push(cashDividend);
    presentValueOfDistributions += cashDividend / (1 + hurdleRate) ** year;
    const retainedBook = book + earnings - totalPayout;
    if (startMultiple !== null && buybackDollars > 0) {
      // Interpolate repurchase P/TBV smoothly from starting multiple toward terminal multiple.
      const buybackMultiple = Math.max(0.4, startMultiple + (terminalMultiple - startMultiple) * (year / 5));
      const executionPrice = book * buybackMultiple;
      const shareReduction = Math.min(0.15, buybackDollars / executionPrice);
      book = retainedBook / (1 - shareReduction);
    } else {
      book = retainedBook;
    }
  }
  const fiveYearTarget = book * terminalMultiple;
  const presentValueOfTerminalPrice = fiveYearTarget / (1 + hurdleRate) ** 5;
  const fairValue = presentValueOfTerminalPrice + presentValueOfDistributions;
  return {
    fiveYearTarget,
    fairValue,
    entryCeiling: fairValue * 0.8,
    presentValueOfDistributions,
    presentValueOfTerminalPrice,
    projectedTangibleBookPerShare: book,
    projectedDistributionsPerShare,
    normalizedReturnOnTangibleEquity: startingReturn,
    payoutRatio,
    hurdleRate,
    terminalGrowth,
    minimumCapitalGrowth,
    terminalReturnOnTangibleEquity,
    ...(franchiseRotcePersistence === undefined ? {} : { franchiseRotcePersistence }),
  };
}
