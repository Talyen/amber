/**
 * Residual-income model for a deposit-taking bank's common shareholders.
 * Values and distributions are per current common share in USD.
 */
export type BankValuationInput = {
  tangibleBookPerShare: number;
  normalizedReturnOnTangibleEquity: number;
  payoutRatio: number;
  minimumCapitalGrowth?: number;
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
  terminalReturnOnTangibleEquity: number;
};

const hurdleRate = 0.10;
const terminalGrowth = 0.03;
const terminalReturnOnTangibleEquity = 0.11;

export function valueBank(input: BankValuationInput): BankValuationEstimate | null {
  const { tangibleBookPerShare, normalizedReturnOnTangibleEquity, payoutRatio, minimumCapitalGrowth = 0.03 } = input;
  if (!Number.isFinite(tangibleBookPerShare) || tangibleBookPerShare <= 0 ||
      !Number.isFinite(normalizedReturnOnTangibleEquity) ||
      !Number.isFinite(payoutRatio) || payoutRatio < 0 || payoutRatio > 1 ||
      !Number.isFinite(minimumCapitalGrowth) || minimumCapitalGrowth < 0 || minimumCapitalGrowth > 0.2) {
    return null;
  }
  // Bound the forecast to reduce dependence on one unusually strong or weak cycle.
  const startingReturn = Math.min(0.25, Math.max(0, normalizedReturnOnTangibleEquity));
  let book = tangibleBookPerShare;
  let presentValueOfDistributions = 0;
  const projectedDistributionsPerShare: number[] = [];
  for (let year = 1; year <= 5; year++) {
    const returnOnEquity = startingReturn + (terminalReturnOnTangibleEquity - startingReturn) * (year - 1) / 5;
    const earnings = book * returnOnEquity;
    // Retain enough earnings to fund the capital growth target when possible.
    const distribution = Math.max(0, Math.min(earnings * payoutRatio, earnings - book * minimumCapitalGrowth));
    projectedDistributionsPerShare.push(distribution);
    presentValueOfDistributions += distribution / (1 + hurdleRate) ** year;
    book += earnings - distribution;
  }
  const terminalMultiple = (terminalReturnOnTangibleEquity - terminalGrowth) / (hurdleRate - terminalGrowth);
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
  };
}
