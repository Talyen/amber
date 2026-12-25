import { unstable_cache } from "next/cache";
import { cache } from "react";
import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { getDb } from "@/db";
import {
  annualFinancials,
  companies,
  filingDiffs,
  insiderTrades,
  searchIndexSnapshots,
} from "@/db/schema";
import type { InsiderTradeItem } from "@/components/InsiderRadar";
import type { SearchIndexEntry } from "@/data/search-index";
import { reconcileFilingInputs } from "@/data/filing-supplements";
import { resolveLiveValuationInput } from "@/data/live-valuation-inputs";
import { withValuationBusinessFacts } from "@/data/valuation-business-facts";
import { applyOfficialCompanyValuation, buildSearchIndexEntry, toPortfolioEntry, toSearchIndexEntry, toSectorPeer, type SearchIndexEntryWithBaseScenario, type SectorPeer } from "@/data/search-index";
import { POPULAR_COMPARE_SLUGS, resolveComparisonTickers, toComparisonEntry, toComparisonValuation, type ComparisonEntry } from "@/lib/compare";
import { buildCompareCompanyHistory, COMPARE_HISTORY_YEARS, type CompareCompanyHistory } from "@/lib/compare-history";
import { normalizeCompanyName } from "@/lib/company-name";
import { toCommandSearchEntry, type CommandSearchEntry } from "@/lib/company-search";
import { exchangeDate } from "@/lib/market-price";
import { topRanked } from "@/lib/top-ranked";
import { queryInsiderBuySummaries, queryMaterialEventSummaries } from "@/data/filing-summaries";
import { periodicFilingType, type CompanySnapshot, type FilingDiffItem } from "@/lib/finance";
import { getValuationLookups } from "@/lib/official-valuation-reader";

export type { InsiderBuySummary, MaterialEventSummary } from "@/data/filing-summaries";

// Market/SEC data refreshes via GitHub Actions, which calls POST /api/revalidate
// to bust these tags immediately after ingestion.
const DAILY_DATA_REVALIDATE_SECONDS = 604800;
const NEON_QUOTA_BACKOFF_MS = 5 * 60 * 1000;
let neonQuotaBackoffUntil = 0;

function isNeonQuotaError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current; depth++) {
    const message = current instanceof Error ? current.message : typeof current === "string" ? current : "";
    if (message.includes("HTTP status 402") || message.toLowerCase().includes("exceeded the quota")) {
      return true;
    }
    current = typeof current === "object" && current !== null && "cause" in current
      ? (current as { cause?: unknown }).cause
      : undefined;
  }
  return false;
}

export function recordDbError(err: unknown) {
  if (isNeonQuotaError(err)) {
    neonQuotaBackoffUntil = Date.now() + NEON_QUOTA_BACKOFF_MS;
  }
}

export function isDbAvailable(): boolean {
  return Boolean(process.env.DATABASE_URL) && Date.now() >= neonQuotaBackoffUntil;
}

async function queryCompanyFromDb(
  ticker: string,
  includeExcerpts = true
): Promise<CompanySnapshot | null> {
  const db = getDb();
  if (!db) return null;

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
        .select({
          id: filingDiffs.id,
          filingType: filingDiffs.filingType,
          filingDate: filingDiffs.filingDate,
          accessionNumber: filingDiffs.accessionNumber,
          section: filingDiffs.section,
          category: filingDiffs.category,
          materiality: filingDiffs.materiality,
          headline: filingDiffs.headline,
          summary: filingDiffs.summary,
          priorExcerpt: includeExcerpts ? filingDiffs.priorExcerpt : sql<string>`''`,
          currentExcerpt: includeExcerpts ? filingDiffs.currentExcerpt : sql<string>`''`,
          signalNote: filingDiffs.signalNote,
        })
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
      filingDiffs: diffRows.map((d) => ({
        id: d.id,
        filingType: d.filingType as FilingDiffItem["filingType"],
        filingDate: d.filingDate,
        accessionNumber: d.accessionNumber,
        section: d.section,
        category: d.category as FilingDiffItem["category"],
        materiality: d.materiality as FilingDiffItem["materiality"],
        headline: d.headline,
        summary: d.summary,
        priorExcerpt: d.priorExcerpt,
        currentExcerpt: d.currentExcerpt,
        signalNote: d.signalNote,
      })),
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
    return getCompanyByTicker(ticker, options?.includeExcerpts ?? true, forSocialImage, omitGlobalCompaniesTag);
  }
  // Every tab reads the quote and financials from the one summary entry, so the
  // Filing diffs tab can never show a different close from the Overview tab.
  const [company, diffs] = await Promise.all([
    getCompanyByTicker(ticker, false, false, omitGlobalCompaniesTag),
    getCompanyFilingDiffs(ticker),
  ]);
  return company && diffs ? { ...company, filingDiffs: diffs } : company;
}

const getCompanyByTicker = cache(async (
  ticker: string,
  includeExcerpts: boolean,
  forSocialImage: boolean,
  omitGlobalCompaniesTag: boolean
): Promise<CompanySnapshot | undefined> => {
  if (!isDbAvailable()) {
    return (await import("@/data/universe")).getCompany(ticker);
  }

  const cachedFetch = unstable_cache(
    async () => {
      const res = await queryCompanyFromDb(ticker, includeExcerpts);
      if (!res) {
        // Throw so unstable_cache never caches transient DB misses for 1 hour
        throw new Error(`Company ${ticker} unavailable from DB`);
      }
      return res;
    },
    [
      forSocialImage
        ? "amber-company-og-v1"
        : omitGlobalCompaniesTag
          ? "amber-company-ticker-tag-v1"
          : includeExcerpts
            ? "amber-company-v8"
            : "amber-company-summary-v1",
      ticker,
    ],
    forSocialImage
      ? { revalidate: DAILY_DATA_REVALIDATE_SECONDS }
      : {
          revalidate: DAILY_DATA_REVALIDATE_SECONDS,
          tags: omitGlobalCompaniesTag ? [`ticker-${ticker}`] : ["companies", `ticker-${ticker}`],
        }
  );

  try {
    return await cachedFetch();
  } catch (err) {
    recordDbError(err);
    return (await import("@/data/universe")).getCompany(ticker);
  }
});

export async function getCompareHistory(
  tickers: readonly string[],
  options?: { omitGlobalCompaniesTag?: boolean }
): Promise<CompareCompanyHistory[]> {
  const omitGlobalCompaniesTag = options?.omitGlobalCompaniesTag ?? false;
  const db = isDbAvailable() ? getDb() : null;
  const histories = await Promise.all(tickers.map(async (ticker) => {
    if (db) {
      const cachedFetch = unstable_cache(
        async () => {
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
              lastFiling: { date: companies.lastFilingDate, periodEnd: companies.lastFilingPeriodEnd },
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
          return buildCompareCompanyHistory(reconcileFilingInputs(withValuationBusinessFacts({
            ...company,
            ticker,
            name: normalizeCompanyName(company.name),
            lastFiling,
            annuals: rows.reverse().map(({ annual }) => annual),
          })));
        },
        [omitGlobalCompaniesTag ? "amber-compare-history-ticker-tag-v1" : "amber-compare-history-v5", ticker],
        {
          revalidate: DAILY_DATA_REVALIDATE_SECONDS,
          tags: omitGlobalCompaniesTag ? [`ticker-${ticker}`] : ["companies", `ticker-${ticker}`],
        }
      );
      try {
        return await cachedFetch();
      } catch (err) {
        recordDbError(err);
        // Keep static coverage available when a database snapshot is missing.
      }
    }

    const company = (await import("@/data/universe")).getCompany(ticker);
    return company ? buildCompareCompanyHistory(company) : null;
  }));
  return histories.filter((history) => history !== null);
}

export async function getAllTickers(
  options?: { omitGlobalCompaniesTag?: boolean }
): Promise<string[]> {
  const omitGlobalCompaniesTag = options?.omitGlobalCompaniesTag ?? false;
  const db = isDbAvailable() ? getDb() : null;
  if (!db) {
    return (await import("@/data/universe")).getStaticTickers();
  }

  const cachedFetch = unstable_cache(
    async () => {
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
    [omitGlobalCompaniesTag ? "amber-all-tickers-decoupled-v1" : "amber-all-tickers-v2"],
    omitGlobalCompaniesTag
      ? { revalidate: DAILY_DATA_REVALIDATE_SECONDS }
      : { revalidate: DAILY_DATA_REVALIDATE_SECONDS, tags: ["companies"] }
  );

  try {
    return await cachedFetch();
  } catch (err) {
    recordDbError(err);
    // Fallback to static universe
  }
  return (await import("@/data/universe")).getStaticTickers();
}

const SEARCH_INDEX_SNAPSHOT_KEY = "v15";

async function querySearchIndexFromDb(now: number): Promise<SearchIndexEntryWithBaseScenario[] | null> {
  const db = getDb();
  if (!db) return null;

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

      index.push(buildSearchIndexEntry({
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
      }, now));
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

async function getSearchIndexWithBaseScenarios(
  now: number,
  forSocialImage = false
): Promise<SearchIndexEntryWithBaseScenario[]> {
  if (!isDbAvailable()) {
    return (await import("@/data/universe")).getStaticSearchIndex(now);
  }

  const cachedFetch = unstable_cache(
    async () => {
      const res = await querySearchIndexFromDb(now);
      if (!res || res.length === 0) {
        throw new Error("Search index unavailable from DB");
      }
      return res;
    },
    [
      forSocialImage
        ? `amber-search-index-og-${SEARCH_INDEX_SNAPSHOT_KEY}`
        : `amber-search-index-${SEARCH_INDEX_SNAPSHOT_KEY}`,
    ],
    forSocialImage
      ? { revalidate: DAILY_DATA_REVALIDATE_SECONDS }
      : {
          revalidate: DAILY_DATA_REVALIDATE_SECONDS,
          tags: ["companies"],
        }
  );

  try {
    return await cachedFetch();
  } catch (err) {
    recordDbError(err);
    return (await import("@/data/universe")).getStaticSearchIndex(now);
  }
}

const getCurrentIndex = cache((forSocialImage = false) =>
  getSearchIndexWithBaseScenarios(Date.now(), forSocialImage)
);

// These readers only use filing and market metrics, independent of published valuations.
type FundamentalsEntry = Omit<SearchIndexEntry,
  "officialValuation" | "operatingValuation" | "operatingValuationShadow" |
  "fairValue" | "fairValueUpsidePct" | "fairValueIssue" | "fairValueLow" | "fairValueHigh">;

export function getFundamentalsIndex(
  options?: { forSocialImage?: boolean; omitGlobalCompaniesTag?: boolean }
): Promise<readonly FundamentalsEntry[]> {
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
  if (!isDbAvailable()) {
    return (await import("@/data/universe")).getStaticSearchIndex(now).map(toCommandSearchEntry);
  }

  const cachedFetch = unstable_cache(
    async () => {
      const res = await querySearchIndexFromDb(now);
      if (!res || res.length === 0) {
        throw new Error("Compact search index unavailable from DB");
      }
      return res.map(toCommandSearchEntry);
    },
    [`amber-compact-search-index-${SEARCH_INDEX_SNAPSHOT_KEY}`],
    {
      revalidate: DAILY_DATA_REVALIDATE_SECONDS,
      tags: ["company-universe"],
    }
  );

  try {
    return await cachedFetch();
  } catch (err) {
    recordDbError(err);
    return (await import("@/data/universe")).getStaticSearchIndex(now).map(toCommandSearchEntry);
  }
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

export const getSearchIndex = cache(async (options?: { forSocialImage?: boolean }): Promise<SearchIndexEntry[]> => {
  const { rows, withValuation } = await getSearchIndexSource(options?.forSocialImage ?? false);
  return rows.map(withValuation);
});

type CachedComparisonCatalogRow = ComparisonEntry & { sourceCik: string | null };

async function getComparisonCatalog(forSocialImage = false): Promise<CachedComparisonCatalogRow[]> {
  const build = async (): Promise<CachedComparisonCatalogRow[]> => {
    const rows = await getCurrentIndex(forSocialImage);
    return rows.map((row) => ({ ...toComparisonEntry(row), sourceCik: row.sourceCik ?? null }));
  };

  if (!isDbAvailable()) return build();

  return unstable_cache(
    build,
    [forSocialImage ? "amber-comparison-catalog-og-v1" : "amber-comparison-catalog-v1"],
    forSocialImage
      ? { revalidate: DAILY_DATA_REVALIDATE_SECONDS }
      : { revalidate: DAILY_DATA_REVALIDATE_SECONDS, tags: ["companies"] }
  )();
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
    const byTicker = new Map(rows.map(row => [row.ticker, row]));
    selected = resolveComparisonTickers(slug, byTicker).map(ticker => byTicker.get(ticker)!);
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
    toPortfolioEntry({ ...row, officialValuation: lookups.official(row.ticker, row.sourceCik) }));
  return { entries, valuationAsOf };
}

async function getStaticInsiderTrades() {
  const { default: trades } = await import("@/data/generated/insider-trades.json");
  return trades as Record<string, InsiderTradeItem[]>;
}
const COMPANY_INSIDER_LIMIT = 24;
const MARKET_INSIDER_LIMIT_PER_TYPE = 60;

function toInsiderTradeItem(row: typeof insiderTrades.$inferSelect): InsiderTradeItem {
  return {
    id: row.id,
    filingDate: row.filingDate,
    insiderName: row.insiderName,
    insiderTitle: row.insiderTitle,
    transactionType: row.transactionType === "Buy" ? "Buy" : "Sell",
    shares: row.shares,
    pricePerShare: row.pricePerShare,
    totalValue: row.totalValue,
    accessionNumber: row.accessionNumber,
  };
}

function newestInsiderTradesFirst(
  a: Pick<InsiderTradeItem, "filingDate">,
  b: Pick<InsiderTradeItem, "filingDate">
) {
  return b.filingDate.localeCompare(a.filingDate);
}

export async function getInsiderTrades(
  rawTicker: string,
  onlyBuys = false,
): Promise<InsiderTradeItem[]> {
  const ticker = rawTicker.trim().toUpperCase();
  const db = isDbAvailable() ? getDb() : null;
  const getStaticTrades = async () =>
    ((await getStaticInsiderTrades())[ticker] ?? [])
      .filter((trade) => !onlyBuys || trade.transactionType === "Buy")
      .toSorted(newestInsiderTradesFirst)
      .slice(0, COMPANY_INSIDER_LIMIT);

  if (!db) return getStaticTrades();

  // Per-ticker Form 4 data is busted via ticker-<T> in /api/revalidate whenever
  // a ticker has new Form 4 activity, so it does not need the global "insiders" tag.
  const cachedFetch = unstable_cache(
    async () => {
      const rows = await db
        .select()
        .from(insiderTrades)
        .where(and(
          eq(insiderTrades.ticker, ticker),
          onlyBuys ? eq(insiderTrades.transactionType, "Buy") : undefined,
        ))
        .orderBy(desc(insiderTrades.filingDate))
        .limit(COMPANY_INSIDER_LIMIT);
      return rows.map(toInsiderTradeItem);
    },
    ["amber-insider-trades-ticker-tag-v1", ticker, ...(onlyBuys ? ["buys"] : [])],
    {
      revalidate: DAILY_DATA_REVALIDATE_SECONDS,
      tags: [`ticker-${ticker}`],
    }
  );

  try {
    return await cachedFetch();
  } catch (err) {
    recordDbError(err);
    return getStaticTrades();
  }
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
  return values.length % 2 === 0
    ? (values[mid - 1] + values[mid]) / 2
    : values[mid];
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
    medianTrueFcfMargin: operatingMargins.length >= 3 ? Number(medianInPlace(operatingMargins).toFixed(1)) : null,
    medianSbcPctRevenue: Number(medianInPlace(sbcRatios).toFixed(1)),
  };
}

export interface TickerSectorContext {
  benchmark: SectorBenchmark | null;
  peers: SectorPeer[];
}

export async function getTickerSectorContext(
  sector: string,
  options?: { omitGlobalCompaniesTag?: boolean }
): Promise<TickerSectorContext> {
  const omitGlobalCompaniesTag = options?.omitGlobalCompaniesTag ?? false;
  const build = async (): Promise<TickerSectorContext> => {
    const entries = await getCurrentIndex(omitGlobalCompaniesTag);
    const sectorCompanies = entries.filter((c) => c.sector === sector);
    return {
      benchmark: getSectorBenchmark(sector, sectorCompanies),
      peers: sectorCompanies.map(toSectorPeer),
    };
  };

  if (!isDbAvailable()) return build();

  const cachedFetch = unstable_cache(
    build,
    [omitGlobalCompaniesTag ? "amber-ticker-sector-context-decoupled-v1" : "amber-ticker-sector-context-v1", sector],
    omitGlobalCompaniesTag
      ? { revalidate: DAILY_DATA_REVALIDATE_SECONDS }
      : { revalidate: DAILY_DATA_REVALIDATE_SECONDS, tags: ["companies"] }
  );
  return cachedFetch();
}

export async function getRelatedComparisonsForTicker(
  ticker: string
): Promise<{ slug: string; label: string }[]> {
  const build = async (): Promise<Record<string, { slug: string; label: string }[]>> => {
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
  };

  const map = isDbAvailable()
    ? await unstable_cache(
        build,
        ["amber-popular-comparisons-v1"],
        { revalidate: DAILY_DATA_REVALIDATE_SECONDS, tags: ["companies"] }
      )()
    : await build();
  return map[ticker] ?? [];
}

export interface MarketInsiderFeedItem extends InsiderTradeItem {
  ticker: string;
}

function selectStaticMarketInsiders(byTicker: Record<string, InsiderTradeItem[]>): MarketInsiderFeedItem[] {
  const companies = Object.entries(byTicker);
  function* tradesOfType(type: InsiderTradeItem["transactionType"]) {
    for (const [ticker, items] of companies) {
      for (const trade of items) {
        if (trade.transactionType === type) yield { ticker, trade };
      }
    }
  }
  const recent = (type: InsiderTradeItem["transactionType"]) =>
    topRanked(tradesOfType(type), MARKET_INSIDER_LIMIT_PER_TYPE, (a, b) => newestInsiderTradesFirst(a.trade, b.trade));
  return [...recent("Buy"), ...recent("Sell")]
    .map(({ ticker, trade }) => ({ ...trade, ticker }))
    .sort(newestInsiderTradesFirst);
}

let staticMarketInsiders: MarketInsiderFeedItem[] | undefined;

async function getStaticMarketInsiders(): Promise<MarketInsiderFeedItem[]> {
  if (!staticMarketInsiders) {
    const trades = await getStaticInsiderTrades();
    staticMarketInsiders ??= selectStaticMarketInsiders(trades);
  }
  return staticMarketInsiders.map((trade) => ({ ...trade }));
}

export async function getRecentMarketInsiders(
  options?: { omitGlobalTags?: boolean }
): Promise<
  MarketInsiderFeedItem[]
> {
  const omitGlobalTags = options?.omitGlobalTags ?? false;
  const db = isDbAvailable() ? getDb() : null;
  if (!db) return getStaticMarketInsiders();

  const cachedFetch = unstable_cache(
    async () => {
      // Reserve room for purchases alongside higher-volume sales.
      const [buyRows, sellRows] = await Promise.all([
        db
          .select()
          .from(insiderTrades)
          .where(eq(insiderTrades.transactionType, "Buy"))
          .orderBy(desc(insiderTrades.filingDate))
          .limit(MARKET_INSIDER_LIMIT_PER_TYPE),
        db
          .select()
          .from(insiderTrades)
          .where(eq(insiderTrades.transactionType, "Sell"))
          .orderBy(desc(insiderTrades.filingDate))
          .limit(MARKET_INSIDER_LIMIT_PER_TYPE),
      ]);
      const rows = [...buyRows, ...sellRows].sort(newestInsiderTradesFirst);
      return rows.map((row) => ({
        ...toInsiderTradeItem(row),
        ticker: row.ticker,
      }));
    },
    [omitGlobalTags ? "amber-market-insiders-decoupled-v1" : "amber-market-insiders-v3"],
    omitGlobalTags
      ? { revalidate: DAILY_DATA_REVALIDATE_SECONDS }
      : { revalidate: DAILY_DATA_REVALIDATE_SECONDS, tags: ["insiders"] }
  );

  try {
    return await cachedFetch();
  } catch (err) {
    recordDbError(err);
    return getStaticMarketInsiders();
  }
}

export interface MarketFilingDiffItem {
  id: string;
  ticker: string;
  companyName: string;
  sector: string;
  filingType: string;
  filingDate: string;
  accessionNumber: string;
  section: string;
  category: string;
  materiality: "High" | "Medium" | "Watch";
  headline: string;
  summary: string;
  priorExcerpt: string;
  currentExcerpt: string;
  signalNote: string;
  source: string;
}

const filingMaterialityRank = { High: 0, Medium: 1, Watch: 2 };

function staticFilingDiffsForCompany(
  company: Pick<CompanySnapshot, "ticker" | "name" | "sector" | "filingDiffs">,
): MarketFilingDiffItem[] {
  return company.filingDiffs.map((diff) => ({
    ...diff,
    ticker: company.ticker,
    companyName: company.name,
    sector: company.sector,
    source: diff.section.toLowerCase().includes("item") ? "text-diff" : "xbrl",
  }));
}

function compareFilingDiffs(a: MarketFilingDiffItem, b: MarketFilingDiffItem): number {
  return b.filingDate.localeCompare(a.filingDate) ||
    filingMaterialityRank[a.materiality] - filingMaterialityRank[b.materiality] ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

let staticFilingDiffs: MarketFilingDiffItem[] | undefined;
let staticFilingDiffsById: Map<string, MarketFilingDiffItem> | undefined;

async function getSortedStaticFilingDiffs(): Promise<MarketFilingDiffItem[]> {
  const { getStaticCompaniesWithFilings } = await import("@/data/universe");
  if (!staticFilingDiffs) {
    const filings: MarketFilingDiffItem[] = [];
    for (const company of getStaticCompaniesWithFilings()) {
      for (const diff of staticFilingDiffsForCompany(company)) filings.push(diff);
    }
    staticFilingDiffs = filings.sort(compareFilingDiffs);
  }
  return staticFilingDiffs;
}

function selectMarketFilingDiffs(
  db: NonNullable<ReturnType<typeof getDb>>,
  includeExcerpts = false
) {
  return db
    .select({
      id: filingDiffs.id,
      ticker: filingDiffs.ticker,
      companyName: companies.name,
      sector: companies.sector,
      filingType: filingDiffs.filingType,
      filingDate: filingDiffs.filingDate,
      accessionNumber: filingDiffs.accessionNumber,
      section: filingDiffs.section,
      category: filingDiffs.category,
      materiality: filingDiffs.materiality,
      headline: filingDiffs.headline,
      summary: filingDiffs.summary,
      priorExcerpt: includeExcerpts ? filingDiffs.priorExcerpt : sql<string>`''`,
      currentExcerpt: includeExcerpts ? filingDiffs.currentExcerpt : sql<string>`''`,
      signalNote: filingDiffs.signalNote,
      source: filingDiffs.source,
    })
    .from(filingDiffs)
    .innerJoin(companies, eq(filingDiffs.ticker, companies.ticker));
}

function toMarketFilingDiff(row: Omit<MarketFilingDiffItem, "materiality"> & { materiality: string }): MarketFilingDiffItem {
  return {
    ...row,
    companyName: normalizeCompanyName(row.companyName),
    materiality: row.materiality === "High" || row.materiality === "Medium" ? row.materiality : "Watch",
  };
}

const filingDiffOrder = [
  desc(filingDiffs.filingDate),
  sql`case ${filingDiffs.materiality} when 'High' then 0 when 'Medium' then 1 else 2 end`,
  asc(filingDiffs.id),
];

const RECENT_FILING_DIFFS_CANONICAL_LIMIT = 200;

export async function getRecentFilingDiffs(
  limit = RECENT_FILING_DIFFS_CANONICAL_LIMIT,
  options?: { includeExcerpts?: boolean; omitGlobalTags?: boolean }
): Promise<MarketFilingDiffItem[]> {
  const includeExcerpts = options?.includeExcerpts ?? false;
  const omitGlobalTags = options?.omitGlobalTags ?? false;
  if (isDbAvailable()) {
    const fetchLimit = limit <= RECENT_FILING_DIFFS_CANONICAL_LIMIT
      ? RECENT_FILING_DIFFS_CANONICAL_LIMIT
      : limit;
    const cachedFetch = unstable_cache(
      async () => {
        const db = getDb();
        if (!db) throw new Error("DB unavailable");
        const rows = await selectMarketFilingDiffs(db, includeExcerpts)
          .orderBy(...filingDiffOrder)
          .limit(fetchLimit);
        if (rows.length === 0) throw new Error("No filing diffs returned from DB");
        return rows.map(toMarketFilingDiff);
      },
      [
        omitGlobalTags
          ? (includeExcerpts ? "amber-recent-filing-diffs-decoupled-v1" : "amber-recent-filing-diffs-summary-decoupled-v1")
          : (includeExcerpts ? "amber-recent-filing-diffs-v3" : "amber-recent-filing-diffs-summary-v1"),
        String(fetchLimit),
      ],
      omitGlobalTags
        ? { revalidate: DAILY_DATA_REVALIDATE_SECONDS }
        : { revalidate: DAILY_DATA_REVALIDATE_SECONDS, tags: ["filings"] },
    );
    try {
      const items = await cachedFetch();
      return items.slice(0, limit);
    } catch (err) {
      recordDbError(err);
      // Keep the bundled filing feed available during database outages.
    }
  }
  return (await getSortedStaticFilingDiffs()).slice(0, limit);
}

// Next can pass an escaped path segment to the page, metadata and social image.
const getFilingDiffByIdCached = cache(async (
  segment: string,
  forSocialImage: boolean
): Promise<MarketFilingDiffItem | null> => {
  if (!segment) return null;
  let id = segment;
  try {
    id = decodeURIComponent(segment);
  } catch {
    // An already-decoded filing ID may contain a literal percent sign.
  }
  if (isDbAvailable()) {
    const cachedFetch = unstable_cache(
      async () => {
        const db = getDb();
        if (!db) throw new Error("DB unavailable");
        const [row] = await selectMarketFilingDiffs(db, !forSocialImage)
          .where(eq(filingDiffs.id, id))
          .limit(1);
        return row ? toMarketFilingDiff(row) : null;
      },
      [forSocialImage ? "amber-filing-diff-og-v1" : "amber-filing-diff-by-id-v1", id],
      // Filing diff permalinks are immutable once published, so do not purge them on nightly runs.
      { revalidate: DAILY_DATA_REVALIDATE_SECONDS },
    );
    try {
      const row = await cachedFetch();
      if (row) return row;
    } catch (err) {
      recordDbError(err);
      // Keep bundled permalinks available during database outages.
    }
  }

  if (staticFilingDiffsById) return staticFilingDiffsById.get(id) ?? null;
  const filings = await getSortedStaticFilingDiffs();
  if (!staticFilingDiffsById) {
    const byId = new Map<string, MarketFilingDiffItem>();
    for (const diff of filings) {
      if (!byId.has(diff.id)) byId.set(diff.id, diff);
    }
    staticFilingDiffsById = byId;
  }
  return staticFilingDiffsById.get(id) ?? null;
});

export function getFilingDiffById(
  segment: string,
  options?: { forSocialImage?: boolean }
): Promise<MarketFilingDiffItem | null> {
  return getFilingDiffByIdCached(segment, options?.forSocialImage ?? false);
}

const TICKER_FILING_DIFFS_CANONICAL_LIMIT = 30;

export async function getFilingDiffsForTickers(
  tickers: string[],
  limit = TICKER_FILING_DIFFS_CANONICAL_LIMIT,
  options?: { includeExcerpts?: boolean }
): Promise<MarketFilingDiffItem[]> {
  const normalized = [...new Set(tickers.map((ticker) => ticker.trim().toUpperCase()).filter(Boolean))].sort();
  if (normalized.length === 0) return [];
  const includeExcerpts = options?.includeExcerpts ?? false;

  if (isDbAvailable()) {
    // Callers (/api/portfolio/signals, /api/public/signals) already cache on the CDN
    // for 24h; querying Neon directly avoids unbounded per-portfolio ISR Data Cache writes.
    try {
      const db = getDb();
      if (!db) throw new Error("DB unavailable");
      const rows = await selectMarketFilingDiffs(db, includeExcerpts)
        .where(inArray(filingDiffs.ticker, normalized))
        .orderBy(...filingDiffOrder)
        .limit(limit);
      if (rows.length > 0) return rows.map(toMarketFilingDiff);
    } catch (err) {
      recordDbError(err);
      // Use the bundled filings for these tickers when the live feed is unavailable.
    }
  }

  const { getCompany } = await import("@/data/universe");
  return normalized.flatMap((ticker) => {
    const company = getCompany(ticker);
    return company ? staticFilingDiffsForCompany(company) : [];
  }).sort(compareFilingDiffs).slice(0, limit);
}

export async function getCompanyFilingDiffs(rawTicker: string): Promise<FilingDiffItem[] | null> {
  const ticker = rawTicker.trim().toUpperCase();
  if (!ticker) return null;

  if (isDbAvailable()) {
    const cachedFetch = unstable_cache(
      async (): Promise<FilingDiffItem[] | null> => {
        const db = getDb();
        if (!db) throw new Error("DB unavailable");
        const [[companyRow], diffRows] = await Promise.all([
          db
            .select({ ticker: companies.ticker })
            .from(companies)
            .where(eq(companies.ticker, ticker))
            .limit(1),
          db
            .select({
              id: filingDiffs.id,
              filingType: filingDiffs.filingType,
              filingDate: filingDiffs.filingDate,
              accessionNumber: filingDiffs.accessionNumber,
              section: filingDiffs.section,
              category: filingDiffs.category,
              materiality: filingDiffs.materiality,
              headline: filingDiffs.headline,
              summary: filingDiffs.summary,
              priorExcerpt: filingDiffs.priorExcerpt,
              currentExcerpt: filingDiffs.currentExcerpt,
              signalNote: filingDiffs.signalNote,
            })
            .from(filingDiffs)
            .where(eq(filingDiffs.ticker, ticker))
            .orderBy(desc(filingDiffs.filingDate)),
        ]);
        if (!companyRow) return null;
        return diffRows.map((d) => ({
          id: d.id,
          filingType: d.filingType as FilingDiffItem["filingType"],
          filingDate: d.filingDate,
          accessionNumber: d.accessionNumber,
          section: d.section,
          category: d.category as FilingDiffItem["category"],
          materiality: d.materiality as FilingDiffItem["materiality"],
          headline: d.headline,
          summary: d.summary,
          priorExcerpt: d.priorExcerpt,
          currentExcerpt: d.currentExcerpt,
          signalNote: d.signalNote,
        }));
      },
      ["amber-company-filing-diffs-v1", ticker],
      { revalidate: DAILY_DATA_REVALIDATE_SECONDS, tags: [`ticker-${ticker}`] },
    );
    try {
      const diffs = await cachedFetch();
      if (diffs !== null) return diffs;
    } catch (err) {
      recordDbError(err);
    }
  }

  const { getCompany } = await import("@/data/universe");
  const company = getCompany(ticker);
  return company ? company.filingDiffs : null;
}

const TICKER_INSIDERS_CANONICAL_LIMIT = 40;

export async function getInsiderTradesForTickers(
  tickers: string[],
  limit = TICKER_INSIDERS_CANONICAL_LIMIT,
  onlyBuys = false,
): Promise<MarketInsiderFeedItem[]> {
  const normalized = [...new Set(tickers.map((t) => t.trim().toUpperCase()).filter(Boolean))];
  if (normalized.length === 0) return [];

  const fallback = async () => {
    if (!onlyBuys) return [];
    const trades = await getStaticInsiderTrades();
    return normalized.flatMap((ticker) => (trades[ticker] ?? [])
      .filter((trade) => trade.transactionType === "Buy")
      .map((trade) => ({ ...trade, ticker })))
      .sort((a, b) => newestInsiderTradesFirst(a, b) || b.totalValue - a.totalValue || a.id.localeCompare(b.id))
      .slice(0, limit);
  };

  if (normalized.length === 1) {
    const ticker = normalized[0];
    // Filter in the query: a run of recent sales would otherwise push older buys past the row limit.
    const trades = await getInsiderTrades(ticker, onlyBuys);
    return trades.slice(0, limit).map((trade) => ({ ...trade, ticker }));
  }

  if (!isDbAvailable()) return fallback();

  // Multi-ticker callers (/api/portfolio/signals) already cache on the CDN for 24h;
  // querying Neon directly avoids unbounded per-portfolio ISR Data Cache writes.
  try {
    const db = getDb();
    if (!db) return [];
    const rows = await db
      .select()
      .from(insiderTrades)
      .where(and(
        inArray(insiderTrades.ticker, normalized),
        onlyBuys ? eq(insiderTrades.transactionType, "Buy") : undefined,
      ))
      .orderBy(desc(insiderTrades.filingDate), desc(insiderTrades.totalValue), asc(insiderTrades.id))
      .limit(limit);
    return rows.map((row) => ({ ...toInsiderTradeItem(row), ticker: row.ticker }));
  } catch (err) {
    recordDbError(err);
    return fallback();
  }
}

export async function getInsiderBuySummaries() {
  const db = isDbAvailable() ? getDb() : null;
  if (!db) return {};
  const cachedFetch = unstable_cache(
    () => queryInsiderBuySummaries(db, new Date()),
    ["amber-insider-buy-summaries-v2"],
    { revalidate: DAILY_DATA_REVALIDATE_SECONDS, tags: ["insiders"] }
  );
  try {
    return await cachedFetch();
  } catch (err) {
    recordDbError(err);
    return {};
  }
}

export async function getMaterialEventSummaries() {
  const db = isDbAvailable() ? getDb() : null;
  if (!db) return {};
  const cachedFetch = unstable_cache(
    () => queryMaterialEventSummaries(db, new Date()),
    ["amber-material-event-summaries-v2"],
    { revalidate: DAILY_DATA_REVALIDATE_SECONDS, tags: ["filings"] }
  );
  try {
    return await cachedFetch();
  } catch (err) {
    recordDbError(err);
    return {};
  }
}
