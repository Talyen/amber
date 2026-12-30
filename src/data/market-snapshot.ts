import { gzipSync, gunzipSync } from "node:zlib";
import { cache } from "react";
import { asc, desc, like } from "drizzle-orm";
import { annualFinancials, companies, filingDiffs, insiderTrades } from "@/db/schema";
import { cachedDbQuery, shareInFlight, type AmberDb } from "@/data/db-cache";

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

// Keep filing-only and social pages independent of daily close invalidations.
const readFundamentalsGroup = cache((prefix: string, refresh: Refresh) =>
  cachedDbQuery<Record<string, string> | null>({
    key: ["amber-market-fundamentals-v1", prefix, refresh],
    tags: refresh === "social" ? undefined : [
      ...(refresh === "daily" ? ["companies"] : []),
      `market-group-${prefix}`,
    ],
    // Compress each symbol separately to bound cache transfers while decoding
    // only requested symbols. The cache stores strings, never Date objects.
    // The three refresh policies store the same rows, so concurrent misses share one query.
    query: db => shareInFlight(["market-fundamentals", prefix], async () =>
      Object.fromEntries((await loadFundamentalsGroup(db, prefix)).map(row => [
        row.issuer.ticker, gzipSync(JSON.stringify(row), { level: 1 }).toString("base64"),
      ]))),
    fallback: () => null,
  })
);

const readDisclosuresGroup = cache((prefix: string) =>
  cachedDbQuery<Record<string, string> | null>({
    key: ["amber-market-disclosures-v1", prefix],
    tags: [`market-group-${prefix}`],
    query: async db => Object.fromEntries(Array.from(await loadDisclosuresGroup(db, prefix), ([ticker, row]) => [
      ticker, gzipSync(JSON.stringify(row), { level: 1 }).toString("base64"),
    ])),
    fallback: () => null,
  })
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
  const groups = await Promise.all(Array.from(prefixes, prefix => readFundamentalsGroup(prefix, refresh)));
  if (groups.some(group => group === null)) return null;
  const rows: MarketFundamentalsRow[] = [];
  for (const group of groups) {
    for (const [ticker, packed] of Object.entries(group ?? {})) {
      if (symbols.has(ticker)) rows.push(JSON.parse(gunzipSync(Buffer.from(packed, "base64")).toString()));
    }
  }
  return rows;
}

export async function marketDisclosures(
  tickers: readonly string[],
): Promise<Map<string, MarketDisclosuresRow> | null> {
  const { symbols, prefixes } = normalizeSymbols(tickers);
  const groups = await Promise.all(Array.from(prefixes, prefix => readDisclosuresGroup(prefix)));
  if (groups.some(group => group === null)) return null;
  const rows = new Map<string, MarketDisclosuresRow>();
  for (const group of groups) {
    for (const [ticker, packed] of Object.entries(group ?? {})) {
      if (symbols.has(ticker)) rows.set(ticker, JSON.parse(gunzipSync(Buffer.from(packed, "base64")).toString()));
    }
  }
  return rows;
}

export async function marketRows(
  tickers: readonly string[],
  refresh: Refresh = "filings",
  options?: { includeDisclosures?: boolean },
): Promise<MarketRow[] | null> {
  const includeDisclosures = options?.includeDisclosures ?? true;
  const [fundamentals, disclosures] = await Promise.all([
    marketFundamentals(tickers, refresh),
    includeDisclosures ? marketDisclosures(tickers) : Promise.resolve(null),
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

/** Fills one letter's fundamentals and disclosures for every page that reads them. */
export async function warmMarketGroup(prefix: string) {
  await Promise.all([
    readFundamentalsGroup(prefix, "daily"),
    readFundamentalsGroup(prefix, "filings"),
    readFundamentalsGroup(prefix, "social"),
    readDisclosuresGroup(prefix),
  ]);
}
