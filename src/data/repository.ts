import { cache } from "react";
import { and, asc, desc, eq, ne, sql } from "drizzle-orm";
import {
  annualFinancials,
  companies,
  filingDiffs,
  searchIndexSnapshots,
} from "@/db/schema";
import {
  cachedDbQuery,
  cachedDerived,
  isDbAvailable,
  recordDbError,
  type AmberDb,
} from "@/data/db-cache";
import {
  companyFilingDiffColumns,
  getCompanyFilingDiffs,
  toFilingDiffItem,
} from "@/data/filing-diffs-repository";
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
  COMPARE_HISTORY_YEARS,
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

async function queryCompanyFromDb(
  db: AmberDb,
  ticker: string,
  includeExcerpts = true
): Promise<CompanySnapshot | null> {
  try {
    const [[row], annualRows, diffRows] = await db.batch([
      db
        .select({
          ticker: companies.ticker,
          cik: companies.cik,
          name: companies.name,
          exchange: companies.exchange,
          sector: companies.sector,
          businessFacts: companies.businessFacts,
          tagline: companies.tagline,
          price: companies.price,
          priceAsOf: companies.priceAsOf,
          marketCap: companies.marketCap,
          cashAndEquiv: companies.cashAndEquiv,
          totalDebt: companies.totalDebt,
          lastFilingType: companies.lastFilingType,
          lastFilingDate: companies.lastFilingDate,
          lastFilingPeriodEnd: companies.lastFilingPeriodEnd,
          lastFilingAccession: companies.lastFilingAccession,
          defaultDcf: companies.defaultDcf,
          priceHistory: companies.priceHistory,
          quarterlyFinancials: companies.quarterlyFinancials,
        })
        .from(companies)
        .where(eq(companies.ticker, ticker))
        .limit(1),
      db
        .select({
          fiscalYear: annualFinancials.fiscalYear,
          revenue: annualFinancials.revenue,
          operatingCashFlow: annualFinancials.operatingCashFlow,
          capex: annualFinancials.capex,
          sbc: annualFinancials.sbc,
          buybacks: annualFinancials.buybacks,
          dilutedShares: annualFinancials.dilutedShares,
          grossProfit: annualFinancials.grossProfit,
          rdExpense: annualFinancials.rdExpense,
          sgaExpense: annualFinancials.sgaExpense,
          operatingIncome: annualFinancials.operatingIncome,
          netIncome: annualFinancials.netIncome,
          stockholdersEquity: annualFinancials.stockholdersEquity,
          depreciationAmortization: annualFinancials.depreciationAmortization,
          goodwillIntangibles: annualFinancials.goodwillIntangibles,
          preferredEquity: annualFinancials.preferredEquity,
          preferredDividends: annualFinancials.preferredDividends,
          dividendsPaid: annualFinancials.dividendsPaid,
          periodEndDate: annualFinancials.periodEndDate,
          cashAndEquiv: annualFinancials.cashAndEquiv,
          totalDebt: annualFinancials.totalDebt,
        })
        .from(annualFinancials)
        .where(eq(annualFinancials.ticker, ticker))
        .orderBy(asc(annualFinancials.sortOrder)),
      db
        .select(companyFilingDiffColumns(includeExcerpts))
        .from(filingDiffs)
        .where(eq(filingDiffs.ticker, ticker))
        .orderBy(desc(filingDiffs.filingDate)),
    ]);

    if (!row || annualRows.length === 0) return null;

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
      annuals: annualRows,
      priceHistory: row.priceHistory ?? undefined,
      quarterlyFinancials: row.quarterlyFinancials ?? undefined,
      defaultDcf: row.defaultDcf,
      filingDiffs: diffRows.map(toFilingDiffItem),
    };
    return resolveLiveValuationInput(snapshot);
  } catch (err) {
    recordDbError(err);
    console.warn(`[amber-repo] Neon query failed for ${ticker}, using static snapshot:`, err);
    return null;
  }
}

export async function getCompanySnapshot(
  rawTicker: string,
  options?: { includeExcerpts?: boolean; forSocialImage?: boolean; omitGlobalCompaniesTag?: boolean }
) {
  const ticker = rawTicker.trim().toUpperCase();
  const forSocialImage = options?.forSocialImage ?? false;
  const omitGlobalCompaniesTag = options?.omitGlobalCompaniesTag ?? false;
  if (!(options?.includeExcerpts ?? true) || forSocialImage || !isDbAvailable()) {
    return getCompanyByTicker(
      ticker,
      options?.includeExcerpts ?? true,
      forSocialImage,
      omitGlobalCompaniesTag
    );
  }
  // Every tab reads the quote and financials from the one summary entry, so the
  // Filing diffs tab can never show a different close from the Overview tab.
  const [company, diffs] = await Promise.all([
    getCompanyByTicker(ticker, false, false, omitGlobalCompaniesTag),
    getCompanyFilingDiffs(ticker),
  ]);
  return company && diffs ? { ...company, filingDiffs: diffs } : company;
}

const getCompanyByTicker = cache(
  (
    ticker: string,
    includeExcerpts: boolean,
    forSocialImage: boolean,
    omitGlobalCompaniesTag: boolean
  ): Promise<CompanySnapshot | undefined> =>
    cachedDbQuery({
      key: [
        forSocialImage
          ? "amber-company-og-v1"
          : omitGlobalCompaniesTag
            ? "amber-company-ticker-tag-v1"
            : includeExcerpts
              ? "amber-company-v8"
              : "amber-company-summary-v1",
        ticker,
      ],
      tags: forSocialImage
        ? undefined
        : omitGlobalCompaniesTag
          ? [`ticker-${ticker}`]
          : ["companies", `ticker-${ticker}`],
      query: async (db) => {
        const res = await queryCompanyFromDb(db, ticker, includeExcerpts);
        if (!res) {
          // Throw so unstable_cache never caches transient DB misses.
          throw new Error(`Company ${ticker} unavailable from DB`);
        }
        return res;
      },
      fallback: async () => (await import("@/data/universe")).getCompany(ticker),
    })
);

export async function getCompareHistory(
  tickers: readonly string[],
  options?: { omitGlobalCompaniesTag?: boolean }
): Promise<CompareCompanyHistory[]> {
  const omitGlobalCompaniesTag = options?.omitGlobalCompaniesTag ?? false;
  const histories = await Promise.all(
    tickers.map((ticker) =>
      cachedDbQuery({
        key: [
          omitGlobalCompaniesTag
            ? "amber-compare-history-ticker-tag-v1"
            : "amber-compare-history-v5",
          ticker,
        ],
        tags: omitGlobalCompaniesTag ? [`ticker-${ticker}`] : ["companies", `ticker-${ticker}`],
        query: async (db) => {
          const rows = await db
            .select({
              company: {
                name: companies.name,
                sector: companies.sector,
                cik: companies.cik,
                businessFacts: companies.businessFacts,
                price: companies.price,
                priceAsOf: companies.priceAsOf,
                cashAndEquiv: companies.cashAndEquiv,
                totalDebt: companies.totalDebt,
              },
              lastFiling: {
                date: companies.lastFilingDate,
                periodEnd: companies.lastFilingPeriodEnd,
              },
              annual: {
                fiscalYear: annualFinancials.fiscalYear,
                periodEndDate: annualFinancials.periodEndDate,
                revenue: annualFinancials.revenue,
                operatingCashFlow: annualFinancials.operatingCashFlow,
                capex: annualFinancials.capex,
                sbc: annualFinancials.sbc,
                buybacks: annualFinancials.buybacks,
                dilutedShares: annualFinancials.dilutedShares,
              },
            })
            .from(annualFinancials)
            .innerJoin(companies, eq(companies.ticker, annualFinancials.ticker))
            .where(and(eq(annualFinancials.ticker, ticker), ne(annualFinancials.fiscalYear, "TTM")))
            .orderBy(desc(annualFinancials.sortOrder), desc(annualFinancials.id))
            .limit(COMPARE_HISTORY_YEARS);
          if (rows.length === 0) throw new Error(`Comparison history unavailable for ${ticker}`);

          const { company, lastFiling } = rows[0];
          return buildCompareCompanyHistory(
            reconcileFilingInputs(
              withValuationBusinessFacts({
                ...company,
                ticker,
                name: normalizeCompanyName(company.name),
                lastFiling,
                annuals: rows.reverse().map(({ annual }) => annual),
              })
            )
          );
        },
        fallback: async () => {
          const company = (await import("@/data/universe")).getCompany(ticker);
          return company ? buildCompareCompanyHistory(company) : null;
        },
      })
    )
  );
  return histories.filter((history) => history !== null);
}

export function getAllTickers(options?: { omitGlobalCompaniesTag?: boolean }): Promise<string[]> {
  const omitGlobalCompaniesTag = options?.omitGlobalCompaniesTag ?? false;

  return cachedDbQuery({
    key: [omitGlobalCompaniesTag ? "amber-all-tickers-decoupled-v1" : "amber-all-tickers-v2"],
    tags: omitGlobalCompaniesTag ? undefined : ["companies"],
    query: async (db) => {
      const rows = await db
        .selectDistinct({ ticker: companies.ticker })
        .from(companies)
        .innerJoin(annualFinancials, eq(annualFinancials.ticker, companies.ticker))
        .where(eq(companies.isActive, true));
      if (rows.length === 0) {
        throw new Error("Tickers unavailable from DB");
      }
      return rows.map((r) => r.ticker);
    },
    fallback: async () => (await import("@/data/universe")).getStaticTickers(),
  });
}

const SEARCH_INDEX_SNAPSHOT_KEY = "v15";

async function querySearchIndexFromDb(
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

export async function getCompanyIdentity(
  rawTicker: string
): Promise<{ ticker: string; name: string } | null> {
  const ticker = rawTicker.trim().toUpperCase();
  if (!ticker) return null;
  const entries = await getFundamentalsIndex({ omitGlobalCompaniesTag: true });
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
