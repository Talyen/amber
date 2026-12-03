export type Underwriting = {
  operatingEarningsMultiple: number;
  requiredAnnualRevenueGrowthAtNormalizedMargin: number;
  requiredTerminalRevenueAtNormalizedMargin: number;
  quoteThresholdFor20PctDiscount: number;
  clearsDiscountAtReportedSalesGrowth: boolean;
};

type OperatingCaseInputs = {
  formationPrice: number;
  horizons: Record<string, { underwriting?: Record<string, Underwriting | null> }>;
};

export function fiveYearOperatingCheck(company: OperatingCaseInputs) {
  const scenario = company.horizons["5"]?.underwriting?.fiveYearGrowthCompressedExit;
  if (!scenario || scenario.quoteThresholdFor20PctDiscount <= 0) return null;
  const requiredSalesGrowth = scenario.requiredAnnualRevenueGrowthAtNormalizedMargin;
  // With fixed margin, multiple and shares, the supported price scales with year-five sales.
  const filedSalesGrowth = (scenario.quoteThresholdFor20PctDiscount / company.formationPrice) ** (1 / 5)
    * (1 + requiredSalesGrowth) - 1;
  return {
    filedSalesGrowth, requiredSalesGrowth,
    requiredTerminalRevenueUsd: scenario.requiredTerminalRevenueAtNormalizedMargin,
    exitOperatingEarningsMultiple: scenario.operatingEarningsMultiple,
    entryCeilingUsdPerShare: scenario.quoteThresholdFor20PctDiscount,
    clearsOperatingHurdle: scenario.clearsDiscountAtReportedSalesGrowth,
  };
}

const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });
const sales = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", notation: "compact", maximumFractionDigits: 1 });
const price = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export function describeOperatingCheck(check: ReturnType<typeof fiveYearOperatingCheck>): string[] {
  if (!check) return ["The filing history does not support this five-year scenario."];
  return [
    `The discount hurdle requires year-five revenue of ${sales.format(check.requiredTerminalRevenueUsd)}, equivalent to ${percent.format(check.requiredSalesGrowth)} annual growth. Revenue growth over the five filed years was ${percent.format(check.filedSalesGrowth)} per year.`,
    `This assumes the six-year median operating margin, unchanged diluted shares and an exit operating earnings multiple of ${check.exitOperatingEarningsMultiple.toFixed(1)}×, 20% below the lower of the starting and modeled multiples.`,
    `Continuing the filed growth rate gives a scenario entry ceiling of ${price.format(check.entryCeilingUsdPerShare)} per share. The recorded close was ${check.clearsOperatingHurdle ? "at or below" : "above"} that ceiling.`,
  ];
}
