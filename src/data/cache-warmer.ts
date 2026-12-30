import { getArenaLeaderboard, warmArenaRebalances } from "@/data/arena-repository";
import { getCachedMarketCommunityTheses } from "@/data/community-theses";
import { warmMarketGroup } from "@/data/market-snapshot";
import {
  getCompactSearchIndex,
  getCompanyDirectory,
  getComparisonEntries,
  getFundamentalsIndex,
  getInsiderBuySummaries,
  getMaterialEventSummaries,
  getRecentFilingDiffs,
  getRecentMarketInsiders,
} from "@/data/repository";
import { getWeeklyRecapPage, getWeeklyRecapSummaries } from "@/data/weekly-recaps";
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
    getWeeklyRecapSummaries().then((weeks) => Promise.all(weeks.map(({ weekStart }) => getWeeklyRecapPage(weekStart)))),
  ]);
  await Promise.all([getCompanyDirectory(), getComparisonEntries(), getTrendingTickers()]);

  const tickers = await getFundamentalsIndex();
  const prefixes = Array.from(new Set(tickers.map(({ ticker }) => ticker[0])));
  const concurrency = 6;
  for (let i = 0; i < prefixes.length; i += concurrency) {
    await Promise.all(
      prefixes
        .slice(i, i + concurrency)
        .map((prefix) => warmMarketGroup(prefix)),
    );
  }
  return prefixes.length;
}
