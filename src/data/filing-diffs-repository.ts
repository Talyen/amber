import { cache } from "react";
import { asc, desc, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { companies, filingDiffs } from "@/db/schema";
import { cachedDbQuery, isDbAvailable, recordDbError, type AmberDb } from "@/data/db-cache";
import { queryMaterialEventSummaries } from "@/data/filing-summaries";
import { normalizeCompanyName } from "@/lib/company-name";
import type { CompanySnapshot, FilingDiffItem } from "@/lib/finance";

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

export function companyFilingDiffColumns(includeExcerpts = true) {
  return {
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
  };
}

export function toFilingDiffItem(row: {
  id: string;
  filingType: string;
  filingDate: string;
  accessionNumber: string;
  section: string;
  category: string;
  materiality: string;
  headline: string;
  summary: string;
  priorExcerpt: string;
  currentExcerpt: string;
  signalNote: string;
}): FilingDiffItem {
  return {
    id: row.id,
    filingType: row.filingType as FilingDiffItem["filingType"],
    filingDate: row.filingDate,
    accessionNumber: row.accessionNumber,
    section: row.section,
    category: row.category as FilingDiffItem["category"],
    materiality: row.materiality as FilingDiffItem["materiality"],
    headline: row.headline,
    summary: row.summary,
    priorExcerpt: row.priorExcerpt,
    currentExcerpt: row.currentExcerpt,
    signalNote: row.signalNote,
  };
}

function staticFilingDiffsForCompany(
  company: Pick<CompanySnapshot, "ticker" | "name" | "sector" | "filingDiffs">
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
  return (
    b.filingDate.localeCompare(a.filingDate) ||
    filingMaterialityRank[a.materiality] - filingMaterialityRank[b.materiality] ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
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

function selectMarketFilingDiffs(db: AmberDb, includeExcerpts = false) {
  return db
    .select({
      ...companyFilingDiffColumns(includeExcerpts),
      ticker: filingDiffs.ticker,
      companyName: companies.name,
      sector: companies.sector,
      source: filingDiffs.source,
    })
    .from(filingDiffs)
    .innerJoin(companies, eq(filingDiffs.ticker, companies.ticker));
}

function toMarketFilingDiff(
  row: Omit<MarketFilingDiffItem, "materiality"> & { materiality: string }
): MarketFilingDiffItem {
  return {
    ...row,
    companyName: normalizeCompanyName(row.companyName),
    materiality:
      row.materiality === "High" || row.materiality === "Medium" ? row.materiality : "Watch",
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
  const fetchLimit =
    limit <= RECENT_FILING_DIFFS_CANONICAL_LIMIT ? RECENT_FILING_DIFFS_CANONICAL_LIMIT : limit;

  const items = await cachedDbQuery({
    key: [
      omitGlobalTags
        ? includeExcerpts
          ? "amber-recent-filing-diffs-decoupled-v1"
          : "amber-recent-filing-diffs-summary-decoupled-v1"
        : includeExcerpts
          ? "amber-recent-filing-diffs-v3"
          : "amber-recent-filing-diffs-summary-v1",
      String(fetchLimit),
    ],
    tags: omitGlobalTags ? undefined : ["filings"],
    query: async (db) => {
      const rows = await selectMarketFilingDiffs(db, includeExcerpts)
        .orderBy(...filingDiffOrder)
        .limit(fetchLimit);
      if (rows.length === 0) throw new Error("No filing diffs returned from DB");
      return rows.map(toMarketFilingDiff);
    },
    fallback: () => getSortedStaticFilingDiffs(),
  });

  return items.slice(0, limit);
}

// Next can pass an escaped path segment to the page, metadata and social image.
const getFilingDiffByIdCached = cache(
  async (segment: string, forSocialImage: boolean): Promise<MarketFilingDiffItem | null> => {
    if (!segment) return null;
    let id = segment;
    try {
      id = decodeURIComponent(segment);
    } catch {
      // An already-decoded filing ID may contain a literal percent sign.
    }

    return cachedDbQuery({
      key: [forSocialImage ? "amber-filing-diff-og-v1" : "amber-filing-diff-by-id-v1", id],
      // Filing diff permalinks are immutable once published, so do not purge them on nightly runs.
      query: async (db) => {
        const [row] = await selectMarketFilingDiffs(db, !forSocialImage)
          .where(eq(filingDiffs.id, id))
          .limit(1);
        return row ? toMarketFilingDiff(row) : null;
      },
      fallbackOnNull: true,
      fallback: async () => {
        if (!staticFilingDiffsById) {
          const filings = await getSortedStaticFilingDiffs();
          if (!staticFilingDiffsById) {
            const byId = new Map<string, MarketFilingDiffItem>();
            for (const diff of filings) {
              if (!byId.has(diff.id)) byId.set(diff.id, diff);
            }
            staticFilingDiffsById = byId;
          }
        }
        return staticFilingDiffsById.get(id) ?? null;
      },
    });
  }
);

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
  const normalized = [
    ...new Set(tickers.map((ticker) => ticker.trim().toUpperCase()).filter(Boolean)),
  ].sort();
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
  return normalized
    .flatMap((ticker) => {
      const company = getCompany(ticker);
      return company ? staticFilingDiffsForCompany(company) : [];
    })
    .sort(compareFilingDiffs)
    .slice(0, limit);
}

export async function getCompanyFilingDiffs(rawTicker: string): Promise<FilingDiffItem[] | null> {
  const ticker = rawTicker.trim().toUpperCase();
  if (!ticker) return null;

  return cachedDbQuery({
    key: ["amber-company-filing-diffs-v1", ticker],
    tags: [`ticker-${ticker}`],
    query: async (db): Promise<FilingDiffItem[] | null> => {
      const [[companyRow], diffRows] = await Promise.all([
        db
          .select({ ticker: companies.ticker })
          .from(companies)
          .where(eq(companies.ticker, ticker))
          .limit(1),
        db
          .select(companyFilingDiffColumns(true))
          .from(filingDiffs)
          .where(eq(filingDiffs.ticker, ticker))
          .orderBy(desc(filingDiffs.filingDate)),
      ]);
      if (!companyRow) return null;
      return diffRows.map(toFilingDiffItem);
    },
    fallbackOnNull: true,
    fallback: async () => {
      const { getCompany } = await import("@/data/universe");
      const company = getCompany(ticker);
      return company ? company.filingDiffs : null;
    },
  });
}

export function getMaterialEventSummaries() {
  return cachedDbQuery({
    key: ["amber-material-event-summaries-v2"],
    tags: ["filings"],
    query: (db) => queryMaterialEventSummaries(db, new Date()),
    fallback: () => ({}),
  });
}
