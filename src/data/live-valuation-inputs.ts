import { getFilingEarningsShares, getFilingValuationShares, reconcileFilingInputs } from "./filing-supplements.ts";
import { getReportedFfo } from "./reit-ffo.ts";
import { withValuationBusinessFacts } from "./valuation-business-facts.ts";
import { isReit, type CompanySnapshot, type ResolvedValuationInputs } from "../lib/finance.ts";

type LiveValuationInput = Pick<CompanySnapshot, "ticker" | "sector" | "price" | "cashAndEquiv" | "totalDebt" | "annuals"> &
  Partial<Pick<CompanySnapshot, "cik" | "priceAsOf" | "marketCap" | "sic" | "businessFacts" | "valuationInputs">> &
  { lastFiling?: Partial<Pick<CompanySnapshot["lastFiling"], "date" | "periodEnd">> };

export function resolveLiveValuationInput<T extends LiveValuationInput>(raw: T): T & {
  valuationInputs: ResolvedValuationInputs;
} {
  const company = reconcileFilingInputs(withValuationBusinessFacts(raw));
  if (company.valuationInputs) return { ...company, valuationInputs: company.valuationInputs };
  const latest = company.annuals.at(-1);
  const reportedFfo = isReit(company) ? Object.fromEntries(company.annuals.flatMap(({ periodEndDate }) => {
    const filed = getReportedFfo(company.cik, periodEndDate);
    return periodEndDate && filed ? [[periodEndDate, filed]] : [];
  })) : undefined;
  return {
    ...company,
    valuationInputs: {
      valuationShares: latest ? getFilingValuationShares(company, latest) : undefined,
      earningsShares: latest ? getFilingEarningsShares(company, latest) : undefined,
      reportedFfo,
    },
  };
}
