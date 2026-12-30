import { getArenaLeaderboard, warmArenaRebalances } from "@/data/arena-repository";
import { getCachedMarketCommunityTheses } from "@/data/community-theses";
import { getFilingPermalinkGroup } from "@/data/filing-diffs-repository";
import { warmMarketGroup } from "@/data/market-snapshot";
import {
  getCompactSearchIndex,
  getComparisonEntries,
  getFundamentalsIndex,
  getInsiderBuySummaries,
  getMaterialEventSummaries,
  getRecentFilingDiffs,
  getRecentMarketInsiders,
} from "@/data/repository";
import { getWeeklyRecapSummaries } from "@/data/weekly-recaps";
import { getTrendingTickers } from "@/lib/trending";

/**
 * Reloads the shared market caches in one pass after a nightly purge. Left to
 * visitors, each cold group wakes Neon separately and keeps it running for its
 * five-minute idle window. Entries that are still cached cost no query.
 */
export async function warmMarketCaches() {
  await Promise.all([
    getFundamentalsIndex(),
    getFundamentalsIndex({ omitGlobalCompaniesTag: true }),
    getCompactSearchIndex(),
    getRecentFilingDiffs(),
    getMaterialEventSummaries(),
    getRecentMarketInsiders(),
    getInsiderBuySummaries(),
    getArenaLeaderboard(),
    warmArenaRebalances(),
    getCachedMarketCommunityTheses(),
    getWeeklyRecapSummaries(),
  ]);
  await Promise.all([getComparisonEntries(), getTrendingTickers()]);

  const tickers = await getFundamentalsIndex();
  const prefixes = new Set(tickers.map(({ ticker }) => ticker[0]));
  for (const prefix of prefixes) {
    await Promise.all([warmMarketGroup(prefix), getFilingPermalinkGroup(prefix)]);
  }
  return prefixes.size;
}
