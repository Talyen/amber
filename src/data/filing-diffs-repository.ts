import { cache } from "react";
import { asc, desc, eq, like, sql } from "drizzle-orm";
import { marketDisclosures } from "@/data/market-snapshot";
import { companies, filingDiffs } from "@/db/schema";
import { cachedDbQuery, type AmberDb } from "@/data/db-cache";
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
}, includeExcerpts = true): FilingDiffItem {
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
    priorExcerpt: includeExcerpts ? row.priorExcerpt : "",
    currentExcerpt: includeExcerpts ? row.currentExcerpt : "",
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

// Filing IDs start with their ticker, so permalinks and their social images share
// one cached group per first character instead of one Neon query per page.
// Published filings are immutable, so nightly runs do not purge these groups.
export function getFilingPermalinkGroup(prefix: string) {
  return cachedDbQuery<Record<string, MarketFilingDiffItem> | null>({
    key: ["amber-filing-permalinks-v1", prefix],
    query: async (db) => {
      const rows = await selectMarketFilingDiffs(db, true).where(like(filingDiffs.ticker, `${prefix}%`));
      return Object.fromEntries(rows.map((row) => [row.id, toMarketFilingDiff(row)]));
    },
    fallback: () => null,
  });
}

// Next can pass an escaped path segment to the page, metadata and social image.
export const getFilingDiffById = cache(
  async (segment: string): Promise<MarketFilingDiffItem | null> => {
    if (!segment) return null;
    let id = segment;
    try {
      id = decodeURIComponent(segment);
    } catch {
      // An already-decoded filing ID may contain a literal percent sign.
    }

    const prefix = id[0].toUpperCase();
    const group = /^[A-Z0-9]$/.test(prefix) ? await getFilingPermalinkGroup(prefix) : null;
    if (group && Object.hasOwn(group, id)) return group[id];

    // Covers filings published after their group was cached.
    return cachedDbQuery({
      key: ["amber-filing-diff-by-id-v1", id],
      query: async (db) => {
        const [row] = await selectMarketFilingDiffs(db, true)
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

  const [disclosures, index] = await Promise.all([
    marketDisclosures(normalized),
    (await import("@/data/repository")).getFundamentalsIndex({ omitGlobalCompaniesTag: true }),
  ]);
  if (disclosures) {
    const byTicker = new Map(index.map((entry) => [entry.ticker, entry]));
    const items: MarketFilingDiffItem[] = [];
    for (const [ticker, { filings }] of disclosures) {
      const meta = byTicker.get(ticker);
      for (const diff of filings) {
        items.push({
          ...toFilingDiffItem(diff, includeExcerpts),
          ticker,
          companyName: meta?.name ?? ticker,
          sector: meta?.sector ?? "Other",
          source: diff.source,
        });
      }
    }
    if (items.length) return items.sort(compareFilingDiffs).slice(0, limit);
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

  const disclosures = await marketDisclosures([ticker]);
  if (disclosures) {
    const data = disclosures.get(ticker);
    if (data) return data.filings.map(diff => toFilingDiffItem(diff));
    const identity = await (await import("@/data/repository")).getCompanyIdentity(ticker);
    if (identity) return [];
  }
  const { getCompany } = await import("@/data/universe");
  return getCompany(ticker)?.filingDiffs ?? null;
}

export function getMaterialEventSummaries() {
  return cachedDbQuery({
    key: ["amber-material-event-summaries-v2"],
    tags: ["filings"],
    query: (db) => queryMaterialEventSummaries(db, new Date()),
    fallback: () => ({}),
  });
}
