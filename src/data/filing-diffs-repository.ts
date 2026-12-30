import { cache } from "react";
import { asc, desc, eq, sql } from "drizzle-orm";
import { marketDisclosures, marketFiling } from "@/data/market-snapshot";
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

export async function getSortedStaticFilingDiffs(): Promise<MarketFilingDiffItem[]> {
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

export function selectMarketFilingDiffs(db: AmberDb, includeExcerpts = false) {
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

export function toMarketFilingDiff(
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
  options?: { includeExcerpts?: boolean }
): Promise<MarketFilingDiffItem[]> {
  const includeExcerpts = options?.includeExcerpts ?? false;
  const fetchLimit =
    limit <= RECENT_FILING_DIFFS_CANONICAL_LIMIT ? RECENT_FILING_DIFFS_CANONICAL_LIMIT : limit;

  const items = await cachedDbQuery({
    key: [
      includeExcerpts ? "amber-recent-filing-diffs-v3" : "amber-recent-filing-diffs-summary-v1",
      String(fetchLimit),
    ],
    tags: ["filings"],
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
export const getFilingDiffById = cache(
  async (segment: string): Promise<MarketFilingDiffItem | null> => {
    if (!segment) return null;
    let id = segment;
    try {
      id = decodeURIComponent(segment);
    } catch {
      // An already-decoded filing ID may contain a literal percent sign.
    }

    // Permalinks and their social images share the disclosures that company pages
    // cache, so a new filing does not need its own Neon query.
    const published = await marketFiling(id);
    if (published) {
      const { issuer, filing } = published;
      return toMarketFilingDiff({
        ...toFilingDiffItem(filing),
        ticker: filing.ticker,
        companyName: issuer.name,
        sector: issuer.sector,
        source: filing.source,
      });
    }

    // Covers filings published after their disclosures were cached.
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
    marketDisclosures(normalized, "filings"),
    (await import("@/data/repository")).getCompanyDirectory(),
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

  const disclosures = await marketDisclosures([ticker], "filings");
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
