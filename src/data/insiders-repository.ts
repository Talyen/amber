import { and, asc, desc, eq, inArray } from "drizzle-orm";
import type { InsiderTradeItem } from "@/components/InsiderRadar";
import { getDb } from "@/db";
import { insiderTrades } from "@/db/schema";
import { cachedDbQuery, isDbAvailable, recordDbError } from "@/data/db-cache";
import { queryInsiderBuySummaries } from "@/data/filing-summaries";
import { topRanked } from "@/lib/top-ranked";

export interface MarketInsiderFeedItem extends InsiderTradeItem {
  ticker: string;
}

const COMPANY_INSIDER_LIMIT = 24;
const MARKET_INSIDER_LIMIT_PER_TYPE = 60;
const TICKER_INSIDERS_CANONICAL_LIMIT = 40;

async function getStaticInsiderTrades() {
  const { default: trades } = await import("@/data/generated/insider-trades.json");
  return trades as Record<string, InsiderTradeItem[]>;
}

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

export function getInsiderTrades(
  rawTicker: string,
  onlyBuys = false
): Promise<InsiderTradeItem[]> {
  const ticker = rawTicker.trim().toUpperCase();

  // Per-ticker Form 4 data is busted via ticker-<T> in /api/revalidate whenever
  // a ticker has new Form 4 activity, so it does not need the global "insiders" tag.
  return cachedDbQuery({
    key: ["amber-insider-trades-ticker-tag-v1", ticker, ...(onlyBuys ? ["buys"] : [])],
    tags: [`ticker-${ticker}`],
    query: async (db) => {
      const rows = await db
        .select()
        .from(insiderTrades)
        .where(
          and(
            eq(insiderTrades.ticker, ticker),
            onlyBuys ? eq(insiderTrades.transactionType, "Buy") : undefined
          )
        )
        .orderBy(desc(insiderTrades.filingDate))
        .limit(COMPANY_INSIDER_LIMIT);
      return rows.map(toInsiderTradeItem);
    },
    fallback: async () =>
      ((await getStaticInsiderTrades())[ticker] ?? [])
        .filter((trade) => !onlyBuys || trade.transactionType === "Buy")
        .toSorted(newestInsiderTradesFirst)
        .slice(0, COMPANY_INSIDER_LIMIT),
  });
}

function selectStaticMarketInsiders(
  byTicker: Record<string, InsiderTradeItem[]>
): MarketInsiderFeedItem[] {
  const companies = Object.entries(byTicker);
  function* tradesOfType(type: InsiderTradeItem["transactionType"]) {
    for (const [ticker, items] of companies) {
      for (const trade of items) {
        if (trade.transactionType === type) yield { ticker, trade };
      }
    }
  }
  const recent = (type: InsiderTradeItem["transactionType"]) =>
    topRanked(tradesOfType(type), MARKET_INSIDER_LIMIT_PER_TYPE, (a, b) =>
      newestInsiderTradesFirst(a.trade, b.trade)
    );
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

export function getRecentMarketInsiders(
  options?: { omitGlobalTags?: boolean }
): Promise<MarketInsiderFeedItem[]> {
  const omitGlobalTags = options?.omitGlobalTags ?? false;

  return cachedDbQuery({
    key: [omitGlobalTags ? "amber-market-insiders-decoupled-v1" : "amber-market-insiders-v3"],
    tags: omitGlobalTags ? undefined : ["insiders"],
    query: async (db) => {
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
    fallback: getStaticMarketInsiders,
  });
}

export async function getInsiderTradesForTickers(
  tickers: string[],
  limit = TICKER_INSIDERS_CANONICAL_LIMIT,
  onlyBuys = false
): Promise<MarketInsiderFeedItem[]> {
  const normalized = [...new Set(tickers.map((t) => t.trim().toUpperCase()).filter(Boolean))];
  if (normalized.length === 0) return [];

  const fallback = async () => {
    if (!onlyBuys) return [];
    const trades = await getStaticInsiderTrades();
    return normalized
      .flatMap((ticker) =>
        (trades[ticker] ?? [])
          .filter((trade) => trade.transactionType === "Buy")
          .map((trade) => ({ ...trade, ticker }))
      )
      .sort(
        (a, b) =>
          newestInsiderTradesFirst(a, b) ||
          b.totalValue - a.totalValue ||
          a.id.localeCompare(b.id)
      )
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
      .where(
        and(
          inArray(insiderTrades.ticker, normalized),
          onlyBuys ? eq(insiderTrades.transactionType, "Buy") : undefined
        )
      )
      .orderBy(desc(insiderTrades.filingDate), desc(insiderTrades.totalValue), asc(insiderTrades.id))
      .limit(limit);
    return rows.map((row) => ({ ...toInsiderTradeItem(row), ticker: row.ticker }));
  } catch (err) {
    recordDbError(err);
    return fallback();
  }
}

export function getInsiderBuySummaries() {
  return cachedDbQuery({
    key: ["amber-insider-buy-summaries-v2"],
    tags: ["insiders"],
    query: (db) => queryInsiderBuySummaries(db, new Date()),
    fallback: () => ({}),
  });
}
