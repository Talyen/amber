import { fiscalYearNumber, type AnnualFinancials } from "./finance.ts";

// Match the quality panel's normalized 21% tax assumption and outlier guards.
export function fiscalRoic(row: AnnualFinancials): number | null {
  const { operatingIncome, stockholdersEquity, totalDebt, cashAndEquiv } = row;
  if (operatingIncome == null || stockholdersEquity == null || totalDebt == null || cashAndEquiv == null) return null;
  const capital = stockholdersEquity + (totalDebt - cashAndEquiv);
  if (capital <= 50) return null;
  const result = operatingIncome * 0.79 / capital * 100;
  return result >= -60 && result <= 150 ? result : null;
}

export function fiscalTrends(annuals: AnnualFinancials[]) {
  const fiscal = annuals.filter(row => fiscalYearNumber(row.fiscalYear) !== undefined);
  const end = fiscalYearNumber(fiscal.at(-1)?.fiscalYear ?? "");
  if (!end) return [];
  // Preserve missing years as gaps. A trailing period overlaps the last fiscal year.
  const start = Math.max(end - 4, fiscalYearNumber(fiscal[0].fiscalYear)!);
  return Array.from({ length: end - start + 1 }, (_, offset) => {
    const year = start + offset;
    const row = fiscal.find(r => fiscalYearNumber(r.fiscalYear) === year);
    const perShare = (amount?: number | null) =>
      row && row.dilutedShares > 0 && amount != null ? amount / row.dilutedShares : null;
    const margin = (amount?: number | null) =>
      row && row.revenue > 0 && amount != null ? amount / row.revenue * 100 : null;
    const fcf = row ? row.operatingCashFlow - row.capex : null;
    return {
      year, revenue: row?.revenue ?? null, eps: perShare(row?.netIncome),
      fcf: perShare(fcf), margin: margin(row?.operatingIncome),
      trueMargin: margin(row && fcf != null ? fcf - row.sbc : null),
      roic: row ? fiscalRoic(row) : null,
      book: perShare(row?.stockholdersEquity == null ? null : row.stockholdersEquity - (row.preferredEquity ?? 0)), netMargin: margin(row?.netIncome),
    };
  });
}

export type TrendPoint = ReturnType<typeof fiscalTrends>[number];

export function annualGrowth(values: (number | null)[]) {
  const first = values[0], last = values.at(-1);
  if (values.length < 2 || first == null || first <= 0 || last == null || last < 0) return null;
  return ((last / first) ** (1 / (values.length - 1)) - 1) * 100;
}

export const featuredTickers = ["AAPL", "NVDA", "COST", "MSFT", "AMZN", "GOOGL"];

export function financialSummary(annuals: AnnualFinancials[], ticker: string, equityOnly: boolean) {
  const points = fiscalTrends(annuals);
  const rounded = (value: number | null) => value == null ? null : Number(value.toFixed(1));
  return {
    salesGrowth: rounded(annualGrowth(points.map(p => p.revenue))),
    earningsGrowth: rounded(annualGrowth(points.map(p => p.eps))),
    roic: equityOnly ? null : rounded(points.at(-1)?.roic ?? null),
    ...(featuredTickers.includes(ticker) && !equityOnly ? {
      highlights: points.map(p => ({
        year: p.year, revenue: p.revenue, trueMargin: rounded(p.trueMargin), roic: rounded(p.roic),
      })),
    } : {}),
  };
}
