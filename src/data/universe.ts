import type { CompanySnapshot } from "@/lib/finance";
import { resolveLiveValuationInput } from "@/data/live-valuation-inputs";
import { buildSearchIndexEntry } from "@/data/search-index";
import companiesJson from "@/data/generated/companies.json";
import { sanitizeGeneratedCompany } from "@/data/generated-company-sanitize";
import { withValuationBusinessFacts } from "@/data/valuation-business-facts";
import { exchangeDate } from "@/lib/market-price";

export type { SearchIndexEntry } from "@/data/search-index";

const rawCompanies = companiesJson as unknown as CompanySnapshot[];
const resolvedCompanies: CompanySnapshot[] = [];

function resolveCompanyAt(index: number): CompanySnapshot {
  return resolvedCompanies[index] ??= resolveLiveValuationInput(sanitizeGeneratedCompany(rawCompanies[index]));
}

export function getStaticTickers() {
  return rawCompanies.map((company) => company.ticker);
}

export function getStaticCompanies() {
  return rawCompanies.map((_, index) => resolveCompanyAt(index));
}

export function* getStaticCompaniesWithFilings() {
  for (const [index, raw] of rawCompanies.entries()) {
    if (!raw.filingDiffs.length) continue;
    const resolved = resolvedCompanies[index];
    if (resolved) {
      yield resolved;
    } else {
      const { ticker, name, sector, cik, sic, businessFacts, lastFiling, filingDiffs } = raw;
      yield withValuationBusinessFacts(sanitizeGeneratedCompany({
        ticker, name, sector, cik, sic, businessFacts, lastFiling, filingDiffs,
      }));
    }
  }
}

export const FEATURED_TICKERS = ["PLTR", "NVDA", "MSFT", "SNOW", "SHOP", "COST"];
let companyIndexByTicker: Map<string, number> | undefined;

export function getCompany(ticker: string): CompanySnapshot | undefined {
  companyIndexByTicker ??= new Map(rawCompanies.map((company, index) => [company.ticker, index]));
  const index = companyIndexByTicker.get(ticker.trim().toUpperCase());
  return index === undefined ? undefined : resolveCompanyAt(index);
}

let searchIndex: { exchangeDay: string; rows: ReturnType<typeof buildSearchIndexEntry>[] } | undefined;

export function getStaticSearchIndex(now: number) {
  const exchangeDay = exchangeDate(now);
  if (searchIndex?.exchangeDay !== exchangeDay) {
    searchIndex = { exchangeDay, rows: getStaticCompanies().map((company) => buildSearchIndexEntry(company, now)) };
  }
  return searchIndex.rows;
}
