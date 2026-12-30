import type { Metadata } from "next";
import {
  getRecentFilingDiffs,
  getRecentMarketInsiders,
  getFundamentalsIndex,
} from "@/data/repository";
import { getCachedMarketNewsForFeed } from "@/lib/market-news";
import { SITE_URL } from "@/lib/site";
import { SignalFeed, type FeedCompanyEntry } from "@/components/SignalFeed";

export const revalidate = 604800;

export const metadata: Metadata = {
  alternates: { canonical: `${SITE_URL}/feed` },
  title: "Feed | SEC Filings, 8-K Events & Insider Trades",
  description:
    "Recent SEC 10-K/10-Q filing changes, Form 8-K events, Form 4 insider trades, and headlines across your watchlist or the full market.",
};

export default async function FeedPage() {
  const [fullEntries, insiders, diffs, marketNews] = await Promise.all([
    getFundamentalsIndex(),
    getRecentMarketInsiders(),
    getRecentFilingDiffs(160),
    getCachedMarketNewsForFeed().catch(() => ({ items: [], trending: [], fetchedAt: undefined })),
  ]);
  // oxlint-disable-next-line react/purity -- the cached page needs its own render time for hydration.
  const renderedAt = Date.now();
  const entries: FeedCompanyEntry[] = fullEntries.map((e) => ({
    ticker: e.ticker,
    name: e.name,
    sector: e.sector,
    marketCap: e.marketCap,
    lastFilingDate: e.lastFilingDate,
    lastFilingType: e.lastFilingType,
    trueFcf: e.scenarioBasis.equityLensOnly ? null : e.trueFcf,
    trueFcfMargin: e.scenarioBasis.equityLensOnly ? null : e.trueFcfMargin,
    sbcPctRevenue: e.sbcPctRevenue,
    impliedCagr: e.impliedCagr,
  }));
  return (
    <SignalFeed
      entries={entries}
      insiders={insiders}
      diffs={diffs}
      initialTrending={marketNews.trending}
      initialHeadlines={marketNews.items}
      initialHeadlinesFetchedAt={marketNews.fetchedAt}
      renderedAt={renderedAt}
    />
  );
}
