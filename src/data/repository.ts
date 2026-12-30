import { marketFundamentals, marketRows } from "@/data/market-snapshot";
import { cache } from "react";
import { asc, eq, sql } from "drizzle-orm";
import {
  annualFinancials,
  companies,
  searchIndexSnapshots,
} from "@/db/schema";
import {
  cachedDbQuery,
  cachedDerived,
  recordDbError,
  shareInFlight,
  type AmberDb,
} from "@/data/db-cache";
import { toFilingDiffItem } from "@/data/filing-diffs-repository";
import { reconcileFilingInputs } from "@/data/filing-supplements";
import { resolveLiveValuationInput } from "@/data/live-valuation-inputs";
import {
  applyOfficialCompanyValuation,
  buildSearchIndexEntry,
  toPortfolioEntry,
  toSearchIndexEntry,
  toSectorPeer,
  type SearchIndexEntry,
  type SearchIndexEntryWithBaseScenario,
  type SectorPeer,
} from "@/data/search-index";
import { withValuationBusinessFacts } from "@/data/valuation-business-facts";
import {
  POPULAR_COMPARE_SLUGS,
  resolveComparisonTickers,
  toComparisonEntry,
  toComparisonValuation,
  type ComparisonEntry,
} from "@/lib/compare";
import {
  buildCompareCompanyHistory,
  type CompareCompanyHistory,
} from "@/lib/compare-history";
import { normalizeCompanyName } from "@/lib/company-name";
import { toCommandSearchEntry, type CommandSearchEntry } from "@/lib/company-search";
import { periodicFilingType, type CompanySnapshot } from "@/lib/finance";
import { exchangeDate } from "@/lib/market-price";
import { getValuationLookups } from "@/lib/official-valuation-reader";

export { isDbAvailable, recordDbError } from "@/data/db-cache";
export type { InsiderBuySummary, MaterialEventSummary } from "@/data/filing-summaries";
export {
  getCompanyFilingDiffs,
  getFilingDiffById,
  getFilingDiffsForTickers,
  getMaterialEventSummaries,
  getRecentFilingDiffs,
  type MarketFilingDiffItem,
} from "@/data/filing-diffs-repository";
export {
  getInsiderBuySummaries,
  getInsiderTrades,
  getInsiderTradesForTickers,
  getRecentMarketInsiders,
  type MarketInsiderFeedItem,
} from "@/data/insiders-repository";

export async function getCompanySnapshot(
  rawTicker: string,
  options?: { includeExcerpts?: boolean; includeFilings?: boolean; forSocialImage?: boolean; omitGlobalCompaniesTag?: boolean }
) {
  const ticker = rawTicker.trim().toUpperCase();
  const refresh = options?.forSocialImage ? "social" : options?.omitGlobalCompaniesTag ? "filings" : "daily";
  const includeFilings = options?.includeFilings ?? !options?.forSocialImage;
  const [data] = await marketRows([ticker], refresh, { includeDisclosures: includeFilings }) ?? [];
  if (!data?.annuals.length) return (await import("@/data/universe")).getCompany(ticker);
  const { issuer: row, annuals, filings } = data;
  const snapshot: CompanySnapshot = {
    ticker: row.ticker,
    cik: row.cik,
    name: normalizeCompanyName(row.name),
    exchange: row.exchange === "NYSE" ? "NYSE" : "NASDAQ",
    sector: row.sector,
    businessFacts: row.businessFacts,
    tagline: row.tagline.replace(/\s*[\u2014\u00b7]\s*/g, ", "),
    price: row.price,
    priceAsOf: row.priceAsOf,
    marketCap: row.marketCap,
    cashAndEquiv: row.cashAndEquiv,
    totalDebt: row.totalDebt,
    lastFiling: {
      type: periodicFilingType(row.lastFilingType),
      date: row.lastFilingDate,
      periodEnd: row.lastFilingPeriodEnd,
      accessionNumber: row.lastFilingAccession,
    },
    annuals,
    priceHistory: row.priceHistory ?? undefined,
    quarterlyFinancials: row.quarterlyFinancials ?? undefined,
    defaultDcf: row.defaultDcf,
    filingDiffs: filings.map(diff => toFilingDiffItem(diff, options?.includeExcerpts ?? true)),
  };
  return resolveLiveValuationInput(snapshot);
}

export async function getCompareHistory(
  tickers: readonly string[],
  options?: { omitGlobalCompaniesTag?: boolean }
): Promise<CompareCompanyHistory[]> {
  const rows = await marketFundamentals(tickers, options?.omitGlobalCompaniesTag ? "filings" : "daily");
  const histories = await Promise.all(tickers.map(async ticker => {
    const data = rows?.find(row => row.issuer.ticker === ticker);
    if (!data || !data.annuals.some(year => year.fiscalYear !== "TTM")) {
      const company = (await import("@/data/universe")).getCompany(ticker);
      return company ? buildCompareCompanyHistory(company) : null;
    }
    const { issuer, annuals } = data;
    return buildCompareCompanyHistory(reconcileFilingInputs(withValuationBusinessFacts({
      ticker,
      sector: issuer.sector,
      cik: issuer.cik,
      businessFacts: issuer.businessFacts,
      price: issuer.price,
      priceAsOf: issuer.priceAsOf,
      cashAndEquiv: issuer.cashAndEquiv,
      totalDebt: issuer.totalDebt,
      name: normalizeCompanyName(issuer.name),
      lastFiling: { date: issuer.lastFilingDate, periodEnd: issuer.lastFilingPeriodEnd },
      annuals: annuals.filter(year => year.fiscalYear !== "TTM"),
    })));
  }));
  return histories.filter(history => history !== null);
}

export async function getAllTickers(): Promise<string[]> {
  return (await getCompanyDirectory()).map((entry) => entry.ticker);
}

const SEARCH_INDEX_SNAPSHOT_KEY = "v15";

/** The full, social image and command search caches all start from this one large row. */
function querySearchIndexFromDb(db: AmberDb, now: number) {
  return shareInFlight(["search-index-snapshot"], () => loadSearchIndexFromDb(db, now));
}

async function loadSearchIndexFromDb(
  db: AmberDb,
  now: number
): Promise<SearchIndexEntryWithBaseScenario[] | null> {
  try {
    const [snapshot] = await db
      .select({ entries: searchIndexSnapshots.entries })
      .from(searchIndexSnapshots)
      .where(eq(searchIndexSnapshots.key, SEARCH_INDEX_SNAPSHOT_KEY))
      .limit(1);
    if (Array.isArray(snapshot?.entries) && snapshot.entries.length > 0) {
      return snapshot.entries as SearchIndexEntryWithBaseScenario[];
    }
  } catch {
    // Fall back to full table assembly if the snapshot table is unavailable.
  }

  try {
    const [companyRows, annualRows] = await Promise.all([
      db
        .select({
          ticker: companies.ticker,
          cik: companies.cik,
          name: companies.name,
          exchange: companies.exchange,
          sector: companies.sector,
          businessFacts: companies.businessFacts,
          price: companies.price,
          priceAsOf: companies.priceAsOf,
          marketCap: companies.marketCap,
          cashAndEquiv: companies.cashAndEquiv,
          totalDebt: companies.totalDebt,
          defaultDcf: companies.defaultDcf,
          lastFilingType: companies.lastFilingType,
          lastFilingDate: companies.lastFilingDate,
          lastFilingPeriodEnd: companies.lastFilingPeriodEnd,
        })
        .from(companies)
        .where(eq(companies.isActive, true)),
      db
        .select({
          ticker: annualFinancials.ticker,
          fiscalYear: annualFinancials.fiscalYear,
          periodEndDate: annualFinancials.periodEndDate,
          revenue: annualFinancials.revenue,
          operatingCashFlow: annualFinancials.operatingCashFlow,
          capex: annualFinancials.capex,
          sbc: annualFinancials.sbc,
          buybacks: annualFinancials.buybacks,
          dilutedShares: annualFinancials.dilutedShares,
          operatingIncome: annualFinancials.operatingIncome,
          netIncome: annualFinancials.netIncome,
          stockholdersEquity: annualFinancials.stockholdersEquity,
          depreciationAmortization: annualFinancials.depreciationAmortization,
          goodwillIntangibles: annualFinancials.goodwillIntangibles,
          preferredEquity: annualFinancials.preferredEquity,
          preferredDividends: annualFinancials.preferredDividends,
          dividendsPaid: annualFinancials.dividendsPaid,
          cashAndEquiv: annualFinancials.cashAndEquiv,
          totalDebt: annualFinancials.totalDebt,
        })
        .from(annualFinancials)
        .innerJoin(companies, eq(annualFinancials.ticker, companies.ticker))
        .where(eq(companies.isActive, true))
        .orderBy(asc(annualFinancials.sortOrder)),
    ]);

    if (companyRows.length === 0) return null;

    const annualsByTicker = new Map<string, typeof annualRows>();
    for (const row of annualRows) {
      const list = annualsByTicker.get(row.ticker) ?? [];
      list.push(row);
      annualsByTicker.set(row.ticker, list);
    }

    const index: SearchIndexEntryWithBaseScenario[] = [];
    for (const c of companyRows) {
      const annuals = annualsByTicker.get(c.ticker);
      if (!annuals || annuals.length === 0) continue;

      index.push(
        buildSearchIndexEntry(
          {
            ...c,
            exchange: c.exchange === "NYSE" ? "NYSE" : "NASDAQ",
            annuals: annuals.map((a) => ({
              ...a,
              operatingIncome: a.operatingIncome ?? undefined,
              netIncome: a.netIncome ?? undefined,
            })),
            lastFiling: {
              type: periodicFilingType(c.lastFilingType),
              date: c.lastFilingDate,
              periodEnd: c.lastFilingPeriodEnd,
            },
          },
          now
        )
      );
    }

    if (index.length > 0) {
      try {
        await db
          .insert(searchIndexSnapshots)
          .values({
            key: SEARCH_INDEX_SNAPSHOT_KEY,
            exchangeDate: exchangeDate(now),
            entries: index,
            updatedAt: new Date(),
          })
          .onConflictDoUpdate({
            target: searchIndexSnapshots.key,
            set: {
              exchangeDate: sql`excluded.exchange_date`,
              entries: sql`excluded.entries`,
              updatedAt: sql`excluded.updated_at`,
            },
          });
      } catch {
        // Best-effort cache write; never fail reads if snapshot persistence fails.
      }
      return index;
    }

    return null;
  } catch (err) {
    recordDbError(err);
    console.warn("[amber-repo] Neon search index failed, using static index:", err);
    return null;
  }
}

function getSearchIndexWithBaseScenarios(
  now: number,
  forSocialImage = false
): Promise<SearchIndexEntryWithBaseScenario[]> {
  return cachedDbQuery({
    key: [
      forSocialImage
        ? `amber-search-index-og-${SEARCH_INDEX_SNAPSHOT_KEY}`
        : `amber-search-index-${SEARCH_INDEX_SNAPSHOT_KEY}`,
    ],
    tags: forSocialImage ? undefined : ["companies"],
    query: async (db) => {
      const res = await querySearchIndexFromDb(db, now);
      if (!res || res.length === 0) {
        throw new Error("Search index unavailable from DB");
      }
      return res;
    },
    fallback: async () => (await import("@/data/universe")).getStaticSearchIndex(now),
  });
}

const getCurrentIndex = cache((forSocialImage = false) =>
  getSearchIndexWithBaseScenarios(Date.now(), forSocialImage)
);

// These readers only use filing and market metrics, independent of published valuations.
type FundamentalsEntry = Omit<
  SearchIndexEntry,
  | "officialValuation"
  | "operatingValuation"
  | "operatingValuationShadow"
  | "fairValue"
  | "fairValueUpsidePct"
  | "fairValueIssue"
  | "fairValueLow"
  | "fairValueHigh"
>;

export function getFundamentalsIndex(options?: {
  forSocialImage?: boolean;
  omitGlobalCompaniesTag?: boolean;
}): Promise<readonly FundamentalsEntry[]> {
  return getCurrentIndex(Boolean(options?.forSocialImage || options?.omitGlobalCompaniesTag));
}

export type CompanyDirectoryEntry = Pick<FundamentalsEntry, "ticker" | "name" | "sector">;

/**
 * Names and sectors for lookups that need no metrics. The full index is about 18 times
 * larger, and every feed, insider page and comparison would otherwise download and parse it.
 */
export const getCompanyDirectory = cache((): Promise<CompanyDirectoryEntry[]> =>
  cachedDerived({
    key: ["amber-company-directory-v1"],
    tags: ["companies"],
    detachPageTags: true,
    build: async () =>
      (await getCurrentIndex()).map(({ ticker, name, sector }) => ({ ticker, name, sector })),
  })
);

export async function getCompanyIdentity(
  rawTicker: string
): Promise<{ ticker: string; name: string } | null> {
  const ticker = rawTicker.trim().toUpperCase();
  if (!ticker) return null;
  const entries = await getCompanyDirectory();
  const match = entries.find((entry) => entry.ticker === ticker);
  return match ? { ticker: match.ticker, name: match.name } : null;
}

/**
 * Compact ticker universe for Cmd+K and valuation-refresh universe capture.
 * Tagged with "company-universe" separately from "companies" so scope:"universe"
 * revalidation refreshes the ticker list without purging all ticker/compare ISR pages.
 */
export const getCompactSearchIndex = cache(async (): Promise<CommandSearchEntry[]> => {
  const now = Date.now();
  return cachedDbQuery({
    key: [`amber-compact-search-index-${SEARCH_INDEX_SNAPSHOT_KEY}`],
    tags: ["company-universe"],
    query: async (db) => {
      const res = await querySearchIndexFromDb(db, now);
      if (!res || res.length === 0) {
        throw new Error("Compact search index unavailable from DB");
      }
      return res.map(toCommandSearchEntry);
    },
    fallback: async () =>
      (await import("@/data/universe")).getStaticSearchIndex(now).map(toCommandSearchEntry),
  });
});

export const getSearchIndexSource = cache(async (forSocialImage = false) => {
  const [rows, lookups] = await Promise.all([
    getCurrentIndex(forSocialImage),
    getValuationLookups({ forSocialImage }),
  ]);
  function withValuation(row: SearchIndexEntryWithBaseScenario) {
    const { official, operating } = lookups.company(row.ticker, row.sourceCik);
    return applyOfficialCompanyValuation(toSearchIndexEntry(row), official, operating);
  }
  return { rows, withValuation };
});

export const getSearchIndex = cache(
  async (options?: { forSocialImage?: boolean }): Promise<SearchIndexEntry[]> => {
    const { rows, withValuation } = await getSearchIndexSource(options?.forSocialImage ?? false);
    return rows.map(withValuation);
  }
);

type CachedComparisonCatalogRow = ComparisonEntry & { sourceCik: string | null };

function getComparisonCatalog(forSocialImage = false): Promise<CachedComparisonCatalogRow[]> {
  return cachedDerived({
    key: [forSocialImage ? "amber-comparison-catalog-og-v1" : "amber-comparison-catalog-v1"],
    tags: forSocialImage ? undefined : ["companies"],
    build: async () => {
      const rows = await getCurrentIndex(forSocialImage);
      return rows.map((row) => ({ ...toComparisonEntry(row), sourceCik: row.sourceCik ?? null }));
    },
  });
}

export async function getComparisonEntries(
  slug?: string,
  options?: { forSocialImage?: boolean; omitGlobalTags?: boolean }
) {
  const decouple = Boolean(options?.forSocialImage || options?.omitGlobalTags);
  const [rows, lookups] = await Promise.all([
    getComparisonCatalog(decouple),
    getValuationLookups({
      forSocialImage: options?.forSocialImage,
      omitValuationTag: options?.omitGlobalTags,
    }),
  ]);
  let selected = rows;
  if (slug !== undefined) {
    const byTicker = new Map(rows.map((row) => [row.ticker, row]));
    selected = resolveComparisonTickers(slug, byTicker).map((ticker) => byTicker.get(ticker)!);
  }
  return selected.map(({ sourceCik, ...entry }) => ({
    ...entry,
    officialValuation: toComparisonValuation(lookups.official(entry.ticker, sourceCik)),
  }));
}

export async function getPortfolioEntries() {
  const valuationAsOf = Date.now();
  const [rows, lookups] = await Promise.all([
    getSearchIndexWithBaseScenarios(valuationAsOf),
    getValuationLookups(),
  ]);
  const entries = rows.map((row) =>
    toPortfolioEntry({ ...row, officialValuation: lookups.official(row.ticker, row.sourceCik) })
  );
  return { entries, valuationAsOf };
}

export interface SectorBenchmark {
  sector: string;
  count: number;
  medianTrueFcfMargin: number | null;
  medianSbcPctRevenue: number;
}

function medianInPlace(values: number[]): number {
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 === 0 ? (values[mid - 1] + values[mid]) / 2 : values[mid];
}

export function getSectorBenchmark(
  sector: string,
  index: readonly SearchIndexEntry[]
): SectorBenchmark | null {
  const sbcRatios: number[] = [];
  const operatingMargins: number[] = [];
  for (const company of index) {
    if (company.sector !== sector) continue;
    sbcRatios.push(company.sbcPctRevenue);
    if (!company.scenarioBasis.equityLensOnly) operatingMargins.push(company.trueFcfMargin);
  }
  if (sbcRatios.length < 3) return null;

  return {
    sector,
    count: sbcRatios.length,
    medianTrueFcfMargin:
      operatingMargins.length >= 3 ? Number(medianInPlace(operatingMargins).toFixed(1)) : null,
    medianSbcPctRevenue: Number(medianInPlace(sbcRatios).toFixed(1)),
  };
}

export interface TickerSectorContext {
  benchmark: SectorBenchmark | null;
  peers: SectorPeer[];
}

export function getTickerSectorContext(
  sector: string,
  options?: { omitGlobalCompaniesTag?: boolean }
): Promise<TickerSectorContext> {
  const omitGlobalCompaniesTag = options?.omitGlobalCompaniesTag ?? false;
  return cachedDerived({
    key: [
      omitGlobalCompaniesTag
        ? "amber-ticker-sector-context-decoupled-v1"
        : "amber-ticker-sector-context-v1",
      sector,
    ],
    tags: omitGlobalCompaniesTag ? undefined : ["companies"],
    build: async () => {
      const entries = await getCurrentIndex(omitGlobalCompaniesTag);
      const sectorCompanies = entries.filter((c) => c.sector === sector);
      return {
        benchmark: getSectorBenchmark(sector, sectorCompanies),
        peers: sectorCompanies.map(toSectorPeer),
      };
    },
  });
}

export async function getRelatedComparisonsForTicker(
  ticker: string
): Promise<{ slug: string; label: string }[]> {
  const map = await cachedDerived({
    key: ["amber-popular-comparisons-v1"],
    tags: ["companies"],
    build: async (): Promise<Record<string, { slug: string; label: string }[]>> => {
      const entries = await getCurrentIndex(false);
      const available = new Set(entries.map((entry) => entry.ticker));
      const byTicker: Record<string, { slug: string; label: string }[]> = {};
      for (const slug of POPULAR_COMPARE_SLUGS) {
        const tickers = resolveComparisonTickers(slug, available);
        if (tickers.length === 0) continue;
        const item = { slug, label: tickers.join(" vs. ") };
        for (const member of tickers) {
          (byTicker[member] ??= []).push(item);
        }
      }
      return byTicker;
    },
  });
  return map[ticker] ?? [];
}
