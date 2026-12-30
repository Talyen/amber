/**
 * Records stock splits for companies held in Arena entries.
 *
 * Run before sync-prices, so a split is known before the first price that reflects it.
 */

import { pathToFileURL } from "node:url";
import { neon } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-http";
import { min, sql } from "drizzle-orm";
import { arenaPositions, stockSplits } from "../src/db/schema.ts";
import { exchangeDate } from "../src/lib/market-price.ts";
import { parseSplitEvents, type YahooSplitEvents } from "../src/lib/stock-splits.ts";

const DAY_SECONDS = 86_400;

async function fetchSplits(ticker: string, since: string, now: number) {
  const symbol = encodeURIComponent(ticker.replace(/\./g, "-"));
  const query = new URLSearchParams({
    period1: String(Date.parse(since) / 1000),
    period2: String(Math.floor(now / 1000) + DAY_SECONDS),
    interval: "1d",
    events: "split",
  });
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?${query}`, {
        headers: { "User-Agent": "Mozilla/5.0 (compatible; AmberFinance/1.0)" },
        signal: AbortSignal.timeout(12_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const { chart } = await response.json() as {
        chart?: { result?: Array<{ events?: { splits?: YahooSplitEvents } }> };
      };
      const result = chart?.result?.[0];
      if (!result) throw new Error("no chart data");
      const today = exchangeDate(now);
      return parseSplitEvents(result.events?.splits).filter(({ exDate }) => exDate > since && exDate <= today);
    } catch (error) {
      if (attempt === 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
    }
  }
}

async function run() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.log("[amber-splits] DATABASE_URL not set; skipping.");
    return;
  }
  const db = drizzle(neon(url));
  const now = Date.now();
  const held = await db
    .select({ ticker: arenaPositions.ticker, since: min(arenaPositions.shareBasisDate) })
    .from(arenaPositions)
    .groupBy(arenaPositions.ticker);

  const failed: string[] = [];
  let recorded = 0;
  const concurrency = 6;
  for (let i = 0; i < held.length; i += concurrency) {
    await Promise.all(held.slice(i, i + concurrency).map(async ({ ticker, since }) => {
      let splits;
      try {
        splits = await fetchSplits(ticker, since!, now);
      } catch (error) {
        console.warn(`[amber-splits] ${ticker}:`, error);
        failed.push(ticker);
        return;
      }
      if (splits.length === 0) return;
      await db.insert(stockSplits)
        .values(splits.map((split) => ({ ticker, ...split })))
        .onConflictDoUpdate({
          target: [stockSplits.ticker, stockSplits.exDate],
          set: { numerator: sql`excluded.numerator`, denominator: sql`excluded.denominator` },
        });
      recorded += splits.length;
    }));
  }

  console.log(`[amber-splits] Checked ${held.length - failed.length}/${held.length} held companies; ${recorded} splits on record since entry.`);
  if (failed.length > 0) throw new Error(`Could not check splits for ${failed.sort().join(", ")}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await run();
