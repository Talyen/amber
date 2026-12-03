import type { CompanySnapshot } from "@/lib/finance";
import { resolveLiveValuationInput } from "@/data/live-valuation-inputs";
import { buildSearchIndexEntry } from "@/data/search-index";
import companiesJson from "@/data/generated/companies.json";
import { sanitizeGeneratedCompany } from "@/data/generated-company-sanitize";
import { exchangeDate } from "@/lib/market-price";

export type { SearchIndexEntry } from "@/data/search-index";

export const ALL_COMPANIES: CompanySnapshot[] =
  (companiesJson as unknown as CompanySnapshot[]).map((company) =>
    resolveLiveValuationInput(sanitizeGeneratedCompany(company)));

export const FEATURED_TICKERS = ["PLTR", "NVDA", "MSFT", "SNOW", "SHOP", "COST"];
let companiesByTicker: Map<string, CompanySnapshot> | undefined;

export function getCompany(ticker: string): CompanySnapshot | undefined {
  companiesByTicker ??= new Map(ALL_COMPANIES.map((company) => [company.ticker, company]));
  const normalized = ticker.trim().toUpperCase();
  return companiesByTicker.get(normalized);
}

let searchIndex: { exchangeDay: string; rows: ReturnType<typeof buildSearchIndexEntry>[] } | undefined;

export function getStaticSearchIndex(now: number) {
  const exchangeDay = exchangeDate(now);
  if (searchIndex?.exchangeDay !== exchangeDay) {
    searchIndex = { exchangeDay, rows: ALL_COMPANIES.map((company) => buildSearchIndexEntry(company, now)) };
  }
  return searchIndex.rows;
}
