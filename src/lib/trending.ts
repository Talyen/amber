import { and, desc, eq, gte, sql } from "drizzle-orm";
import { sharedCache } from "@/data/db-cache";
import { getDb } from "@/db";
import { arenaPositions, insiderTrades, userWatchlists } from "@/db/schema";
import { getFundamentalsIndex } from "@/data/repository";
import type { SearchIndexEntry } from "@/data/search-index";
import {
  INSIDER_BUY_LOOKBACK_DAYS,
  MIN_ARENA_POSITIONS,
  MIN_INSIDER_BUY_VALUE_M,
  MIN_WATCHLIST_USERS,
  rankTrendingTickers,
  type TrendingTickerItem,
} from "@/lib/trending-ranking";

export { rankTrendingTickers, type TrendingTickerItem };

async function queryTrendingDbSignals(): Promise<{
  recentBuyTickers: string[];
  communityTickers: string[];
}> {
  const recentBuyTickers: string[] = [];
  const communityTickers: string[] = [];

  const db = getDb();
  if (!db) return { recentBuyTickers, communityTickers };

  const cutoffDate = new Date(
    Date.now() - INSIDER_BUY_LOOKBACK_DAYS * 24 * 60 * 60 * 1000
  )
    .toISOString()
    .slice(0, 10);

  const [recentBuys, topWatched, topArena] = await db.batch([
    db
      .select({ ticker: insiderTrades.ticker })
      .from(insiderTrades)
      .where(
        and(
          eq(insiderTrades.transactionType, "Buy"),
          gte(insiderTrades.filingDate, cutoffDate),
          gte(insiderTrades.totalValue, MIN_INSIDER_BUY_VALUE_M)
        )
      )
      .orderBy(desc(insiderTrades.totalValue), desc(insiderTrades.filingDate))
      .limit(15),
    db
      .select({
        ticker: userWatchlists.ticker,
        cnt: sql<number>`count(*)::int`,
      })
      .from(userWatchlists)
      .groupBy(userWatchlists.ticker)
      .having(sql`count(*) >= ${MIN_WATCHLIST_USERS}`)
      .orderBy(desc(sql`count(*)`))
      .limit(6),
    db
      .select({
        ticker: arenaPositions.ticker,
        cnt: sql<number>`count(*)::int`,
      })
      .from(arenaPositions)
      .groupBy(arenaPositions.ticker)
      .having(sql`count(*) >= ${MIN_ARENA_POSITIONS}`)
      .orderBy(desc(sql`count(*)`))
      .limit(6),
  ]);

  for (const b of recentBuys) {
    recentBuyTickers.push(b.ticker);
  }
  for (const w of [...topWatched, ...topArena]) {
    communityTickers.push(w.ticker);
  }
  return { recentBuyTickers, communityTickers };
}

const getCachedTrendingDbSignals = sharedCache(
  queryTrendingDbSignals,
  ["amber-trending-db-signals-v1"],
  { revalidate: 604800, tags: ["insiders", "arena", "companies"] }
);

async function getYahooTrendingSymbols(): Promise<string[]> {
  const res = await fetch(
    "https://query1.finance.yahoo.com/v1/finance/trending/US?count=25",
    {
      headers: { "User-Agent": "Mozilla/5.0" },
      // getCachedTrendingTickers already caches the ranked output.
      cache: "no-store",
      signal: AbortSignal.timeout(5_000),
    }
  );
  if (!res.ok) throw new Error(`Yahoo trending returned HTTP ${res.status}`);
  const data = (await res.json()) as {
    finance?: { result?: Array<{ quotes?: Array<{ symbol?: string }> }> };
  };
  const quotes = data.finance?.result?.[0]?.quotes ?? [];
  return quotes.flatMap(({ symbol }) => symbol ? [symbol] : []);
}

async function computeTrendingTickers(entries?: readonly SearchIndexEntry[]) {
  const [companies, yahooSymbols, dbSignals] = await Promise.all([
    entries ?? getFundamentalsIndex(),
    getYahooTrendingSymbols().catch(() => null),
    (process.env.NODE_ENV === "test" ? queryTrendingDbSignals() : getCachedTrendingDbSignals()).catch(() => null),
  ]);
  return {
    complete: yahooSymbols !== null && dbSignals !== null,
    tickers: rankTrendingTickers(companies, {
      yahooSymbols: yahooSymbols ?? [],
      recentBuyTickers: dbSignals?.recentBuyTickers ?? [],
      communityTickers: dbSignals?.communityTickers ?? [],
    }),
  };
}

/** Carries a ranking built without one of its sources past the cache, so an outage is not stored for days. */
class IncompleteTrendingError extends Error {
  readonly tickers: TrendingTickerItem[];
  constructor(tickers: TrendingTickerItem[]) {
    super("A trending source was unavailable");
    this.tickers = tickers;
  }
}

const getCachedTrendingTickers = sharedCache(
  async () => {
    const { complete, tickers } = await computeTrendingTickers();
    if (!complete) throw new IncompleteTrendingError(tickers);
    return tickers;
  },
  ["amber-trending-tickers-v2"],
  { revalidate: 604800, tags: ["trending", "companies"] }
);

export async function getTrendingTickers(
  entries?: readonly SearchIndexEntry[]
): Promise<TrendingTickerItem[]> {
  if (entries && entries.length > 0 && process.env.NODE_ENV === "test") {
    return (await computeTrendingTickers(entries)).tickers;
  }
  try {
    return await getCachedTrendingTickers();
  } catch (error) {
    if (error instanceof IncompleteTrendingError) return error.tickers;
    throw error;
  }
}
