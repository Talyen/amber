import { gzipSync, gunzipSync } from "node:zlib";
import { cache } from "react";
import { asc, desc, like } from "drizzle-orm";
import { annualFinancials, companies, filingDiffs, insiderTrades } from "@/db/schema";
import { cachedDbQuery, type AmberDb } from "@/data/db-cache";

// Only public market tables belong here. A bounded set of cache entries serves
// arbitrary combinations of symbols without caching individual portfolios.
async function loadMarketGroup(db: AmberDb, prefix: string) {
  const pattern = prefix + "%";
  const [issuers, annuals, filings, trades] = await db.batch([
    db.select().from(companies).where(like(companies.ticker, pattern)),
    db.select().from(annualFinancials).where(like(annualFinancials.ticker, pattern))
      .orderBy(asc(annualFinancials.sortOrder), asc(annualFinancials.id)),
    db.select().from(filingDiffs).where(like(filingDiffs.ticker, pattern))
      .orderBy(desc(filingDiffs.filingDate), asc(filingDiffs.id)),
    db.select().from(insiderTrades).where(like(insiderTrades.ticker, pattern))
      .orderBy(desc(insiderTrades.filingDate), desc(insiderTrades.totalValue), asc(insiderTrades.id)),
  ]);
  const years = Map.groupBy(annuals, row => row.ticker);
  const disclosures = Map.groupBy(filings, row => row.ticker);
  const transactions = Map.groupBy(trades, row => row.ticker);
  return issuers.map(issuer => ({
    issuer,
    annuals: (years.get(issuer.ticker) ?? []).map(({ ticker: _ticker, id: _id, sortOrder: _order, ...year }) => year),
    filings: disclosures.get(issuer.ticker) ?? [],
    trades: transactions.get(issuer.ticker) ?? [],
  }));
}

type Refresh = "daily" | "filings" | "social";
type Group = Awaited<ReturnType<typeof loadMarketGroup>>;

// Keep filing-only and social pages independent of daily close invalidations.
// Do not nest unstable_cache calls: Next bypasses the inner cache on a miss.
const readGroup = cache((prefix: string, refresh: Refresh) =>
  cachedDbQuery<Record<string, string> | null>({
    key: ["amber-market-group-v1", prefix, refresh],
    tags: refresh === "social" ? undefined : [
      ...(refresh === "daily" ? ["companies"] : []),
      `market-group-${prefix}`,
    ],
    // Compress each symbol separately to bound cache transfers while decoding
    // only requested symbols. The cache stores strings, never Date objects.
    query: async db => Object.fromEntries((await loadMarketGroup(db, prefix)).map(row => [
      row.issuer.ticker, gzipSync(JSON.stringify(row), { level: 1 }).toString("base64"),
    ])),
    fallback: () => null,
  })
);

export async function marketRows(tickers: readonly string[], refresh: Refresh = "filings") {
  const symbols = new Set(tickers.filter(ticker => /^[A-Z0-9][A-Z0-9.-]{0,9}$/.test(ticker)));
  const prefixes = new Set(Array.from(symbols, ticker => ticker[0]));
  const groups = await Promise.all(Array.from(prefixes, prefix => readGroup(prefix, refresh)));
  if (groups.some(group => group === null)) return null;
  const rows: Group = [];
  for (const group of groups) {
    for (const [ticker, packed] of Object.entries(group ?? {})) {
      if (symbols.has(ticker)) rows.push(JSON.parse(gunzipSync(Buffer.from(packed, "base64")).toString()));
    }
  }
  return rows;
}
