import { gzipSync, gunzipSync } from "node:zlib";
import { cache } from "react";
import { asc, desc, like } from "drizzle-orm";
import { annualFinancials, companies, filingDiffs, insiderTrades } from "@/db/schema";
import { attachPageTags, cachedDbQuery, shareInFlight, type AmberDb } from "@/data/db-cache";

type CompanyRow = typeof companies.$inferSelect;
type AnnualRow = Omit<typeof annualFinancials.$inferSelect, "ticker" | "id" | "sortOrder">;
type FilingDiffRow = typeof filingDiffs.$inferSelect;
type InsiderTradeRow = typeof insiderTrades.$inferSelect;

export interface MarketFundamentalsRow {
  issuer: CompanyRow;
  annuals: AnnualRow[];
}

export interface MarketDisclosuresRow {
  filings: FilingDiffRow[];
  trades: InsiderTradeRow[];
}

export interface MarketRow extends MarketFundamentalsRow, MarketDisclosuresRow {}

type Refresh = "daily" | "filings" | "social";

// Only public market tables belong here. Separating fundamentals from disclosures
// keeps nightly price refreshes from re-querying filing diffs and insider trades,
// and lets compare-history, embeds, and social images skip disclosures entirely.
async function loadFundamentalsGroup(db: AmberDb, prefix: string): Promise<MarketFundamentalsRow[]> {
  const pattern = prefix + "%";
  const [issuers, annuals] = await db.batch([
    db.select().from(companies).where(like(companies.ticker, pattern)),
    db.select().from(annualFinancials).where(like(annualFinancials.ticker, pattern))
      .orderBy(asc(annualFinancials.sortOrder), asc(annualFinancials.id)),
  ]);
  const years = Map.groupBy(annuals, row => row.ticker);
  return issuers.map(issuer => ({
    issuer,
    annuals: (years.get(issuer.ticker) ?? []).map(({ ticker: _ticker, id: _id, sortOrder: _order, ...year }) => year),
  }));
}

async function loadDisclosuresGroup(db: AmberDb, prefix: string): Promise<Map<string, MarketDisclosuresRow>> {
  const pattern = prefix + "%";
  const [filings, trades] = await db.batch([
    db.select().from(filingDiffs).where(like(filingDiffs.ticker, pattern))
      .orderBy(desc(filingDiffs.filingDate), asc(filingDiffs.id)),
    db.select().from(insiderTrades).where(like(insiderTrades.ticker, pattern))
      .orderBy(desc(insiderTrades.filingDate), desc(insiderTrades.totalValue), asc(insiderTrades.id)),
  ]);
  const disclosures = Map.groupBy(filings, row => row.ticker);
  const transactions = Map.groupBy(trades, row => row.ticker);
  const tickers = new Set([...disclosures.keys(), ...transactions.keys()]);
  const out = new Map<string, MarketDisclosuresRow>();
  for (const ticker of tickers) {
    out.set(ticker, {
      filings: disclosures.get(ticker) ?? [],
      trades: transactions.get(ticker) ?? [],
    });
  }
  return out;
}

// One Data Cache entry per letter for fundamentals and one for disclosures.
// Group tags are detached from the rendering page so a single company's filing
// or Form 4 trade does not invalidate every other issuer sharing its first letter.
const readFundamentalsGroup = cache((prefix: string) =>
  cachedDbQuery<Record<string, string> | null>({
    key: ["amber-market-fundamentals-v2", prefix],
    tags: ["companies", `market-fundamentals-${prefix}`],
    detachPageTags: true,
    // Compress each symbol separately to bound cache transfers while decoding
    // only requested symbols. The cache stores strings, never Date objects.
    query: db => shareInFlight(["market-fundamentals", prefix], async () =>
      Object.fromEntries((await loadFundamentalsGroup(db, prefix)).map(row => [
        row.issuer.ticker, gzipSync(JSON.stringify(row), { level: 1 }).toString("base64"),
      ]))),
    fallback: () => null,
  })
);

const readDisclosuresGroup = cache((prefix: string) =>
  cachedDbQuery<Record<string, string> | null>({
    key: ["amber-market-disclosures-v2", prefix],
    tags: [`market-disclosures-${prefix}`],
    detachPageTags: true,
    query: async db => Object.fromEntries(Array.from(await loadDisclosuresGroup(db, prefix), ([ticker, row]) => [
      ticker, gzipSync(JSON.stringify(row), { level: 1 }).toString("base64"),
    ])),
    fallback: () => null,
  })
);

const decodeFundamentalsRow = cache((packed: string): MarketFundamentalsRow =>
  JSON.parse(gunzipSync(Buffer.from(packed, "base64")).toString())
);

const decodeDisclosuresRow = cache((packed: string): MarketDisclosuresRow =>
  JSON.parse(gunzipSync(Buffer.from(packed, "base64")).toString())
);

function normalizeSymbols(tickers: readonly string[]) {
  const symbols = new Set(tickers.filter(ticker => /^[A-Z0-9][A-Z0-9.-]{0,9}$/.test(ticker)));
  const prefixes = new Set(Array.from(symbols, ticker => ticker[0]));
  return { symbols, prefixes };
}

export async function marketFundamentals(
  tickers: readonly string[],
  refresh: Refresh = "filings",
): Promise<MarketFundamentalsRow[] | null> {
  const { symbols, prefixes } = normalizeSymbols(tickers);
  const groups = await Promise.all(Array.from(prefixes, prefix => readFundamentalsGroup(prefix)));
  if (groups.some(group => group === null)) return null;
  if (refresh !== "social") {
    const tags: string[] = [];
    if (refresh === "daily") tags.push("companies");
    for (const symbol of symbols) tags.push(`ticker-fundamentals-${symbol}`);
    attachPageTags(tags);
  }
  const rows: MarketFundamentalsRow[] = [];
  for (const group of groups) {
    for (const [ticker, packed] of Object.entries(group ?? {})) {
      if (symbols.has(ticker)) rows.push(decodeFundamentalsRow(packed));
    }
  }
  return rows;
}

export type DisclosureScope = "all" | "filings" | "insiders";

export async function marketDisclosures(
  tickers: readonly string[],
  scope: DisclosureScope = "all",
): Promise<Map<string, MarketDisclosuresRow> | null> {
  const { symbols, prefixes } = normalizeSymbols(tickers);
  const groups = await Promise.all(Array.from(prefixes, prefix => readDisclosuresGroup(prefix)));
  if (groups.some(group => group === null)) return null;
  const tags: string[] = [];
  for (const symbol of symbols) {
    if (scope === "all" || scope === "filings") tags.push(`ticker-filings-${symbol}`);
    if (scope === "all" || scope === "insiders") tags.push(`ticker-insiders-${symbol}`);
  }
  attachPageTags(tags);
  const rows = new Map<string, MarketDisclosuresRow>();
  for (const group of groups) {
    for (const [ticker, packed] of Object.entries(group ?? {})) {
      if (symbols.has(ticker)) rows.set(ticker, decodeDisclosuresRow(packed));
    }
  }
  return rows;
}

export async function marketRows(
  tickers: readonly string[],
  refresh: Refresh = "filings",
  options?: { includeDisclosures?: boolean; disclosureScope?: DisclosureScope },
): Promise<MarketRow[] | null> {
  const includeDisclosures = options?.includeDisclosures ?? true;
  const disclosureScope = options?.disclosureScope ?? "filings";
  const [fundamentals, disclosures] = await Promise.all([
    marketFundamentals(tickers, refresh),
    includeDisclosures ? marketDisclosures(tickers, disclosureScope) : Promise.resolve(null),
  ]);
  if (!fundamentals || (includeDisclosures && !disclosures)) return null;
  return fundamentals.map(row => {
    const extra = disclosures?.get(row.issuer.ticker);
    return {
      ...row,
      filings: extra?.filings ?? [],
      trades: extra?.trades ?? [],
    };
  });
}

/**
 * Finds one filing by its ID, which starts with its ticker and then ":" or "-".
 * The page gets no tags because a published filing does not change.
 */
export async function marketFiling(id: string): Promise<{ issuer: CompanyRow; filing: FilingDiffRow } | null> {
  const symbol = id.toUpperCase();
  const prefix = symbol[0] ?? "";
  if (!/^[A-Z0-9]$/.test(prefix)) return null;
  const disclosures = await readDisclosuresGroup(prefix);
  for (const [ticker, packed] of Object.entries(disclosures ?? {})) {
    if (!symbol.startsWith(`${ticker}:`) && !symbol.startsWith(`${ticker}-`)) continue;
    const filing = decodeDisclosuresRow(packed).filings.find(row => row.id === id);
    if (!filing) continue;
    const company = (await readFundamentalsGroup(prefix))?.[ticker];
    return company ? { issuer: decodeFundamentalsRow(company).issuer, filing } : null;
  }
  return null;
}

/** Fills one letter's fundamentals and disclosures for every page that reads them. */
export async function warmMarketGroup(prefix: string) {
  await Promise.all([
    readFundamentalsGroup(prefix),
    readDisclosuresGroup(prefix),
  ]);
}
