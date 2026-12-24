import type { MetadataRoute } from "next";
import { getFundamentalsIndex, getRecentFilingDiffs, getRecentMarketInsiders } from "@/data/repository";
import { buildSitemapCompareSlugs } from "@/lib/compare";
import { sectorSlug } from "@/lib/agentic-data";
import { DISCOVERY_LENSES } from "@/lib/insights";
import { RANKING_DEFINITIONS } from "@/lib/rankings";
import { buildWeeklyRecaps } from "@/lib/weekly-recap";
import { SITE_URL } from "@/lib/site";

export const revalidate = 604800;

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const [entries, recentDiffs, recentInsiders] = await Promise.all([
    getFundamentalsIndex(),
    getRecentFilingDiffs(200),
    getRecentMarketInsiders(),
  ]);
  const tickers = entries.map((entry) => entry.ticker);
  const entryByTicker = new Map(entries.map((entry) => [entry.ticker, entry]));

  const parseDate = (value?: string | null): Date | undefined => {
    if (!value) return undefined;
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? new Date(ms) : undefined;
  };

  const entryLastModified = (entry?: (typeof entries)[number]): Date | undefined => {
    if (!entry) return undefined;
    const priceDate = parseDate(entry.priceAsOf);
    const filingDate = parseDate(entry.lastFilingDate);
    if (priceDate && filingDate) return priceDate > filingDate ? priceDate : filingDate;
    return priceDate ?? filingDate;
  };

  let latestDataMs = 0;
  for (const entry of entries) {
    const d = entryLastModified(entry);
    if (d && d.getTime() > latestDataMs) latestDataMs = d.getTime();
  }
  const latestDataDate = latestDataMs > 0 ? new Date(latestDataMs) : undefined;
  const freshMod = latestDataDate ? { lastModified: latestDataDate } : {};

  const staticRoutes: MetadataRoute.Sitemap = [
    { url: SITE_URL, ...freshMod, changeFrequency: "daily", priority: 1.0 },
    { url: `${SITE_URL}/feed`, ...freshMod, changeFrequency: "daily", priority: 0.95 },
    { url: `${SITE_URL}/filings/upcoming`, ...freshMod, changeFrequency: "daily", priority: 0.92 },
    { url: `${SITE_URL}/rankings`, ...freshMod, changeFrequency: "daily", priority: 0.92 },
    { url: `${SITE_URL}/sectors`, ...freshMod, changeFrequency: "daily", priority: 0.9 },
    { url: `${SITE_URL}/reverse-dcf-calculator`, ...freshMod, changeFrequency: "weekly", priority: 0.9 },
    { url: `${SITE_URL}/sbc-dilution-calculator`, ...freshMod, changeFrequency: "weekly", priority: 0.88 },
    { url: `${SITE_URL}/fcf-yield-calculator`, ...freshMod, changeFrequency: "weekly", priority: 0.88 },
    { url: `${SITE_URL}/rule-of-40-calculator`, ...freshMod, changeFrequency: "weekly", priority: 0.88 },
    { url: `${SITE_URL}/widgets`, ...freshMod, changeFrequency: "weekly", priority: 0.85 },
    { url: `${SITE_URL}/compare`, ...freshMod, changeFrequency: "weekly", priority: 0.9 },
    { url: `${SITE_URL}/portfolio`, changeFrequency: "weekly", priority: 0.9 },
    { url: `${SITE_URL}/arena`, ...freshMod, changeFrequency: "daily", priority: 0.9 },
    { url: `${SITE_URL}/research`, ...freshMod, changeFrequency: "weekly", priority: 0.85 },
    { url: `${SITE_URL}/research/weekly`, ...freshMod, changeFrequency: "weekly", priority: 0.85 },
    { url: `${SITE_URL}/research/true-free-cash-flow`, ...freshMod, changeFrequency: "daily", priority: 0.85 },
    { url: `${SITE_URL}/research/reverse-dcf`, ...freshMod, changeFrequency: "daily", priority: 0.85 },
    { url: `${SITE_URL}/research/sbc-dilution`, ...freshMod, changeFrequency: "daily", priority: 0.85 },
    { url: `${SITE_URL}/research/bank-valuation-rotce`, ...freshMod, changeFrequency: "daily", priority: 0.84 },
    { url: `${SITE_URL}/research/reit-ffo-valuation`, ...freshMod, changeFrequency: "daily", priority: 0.84 },
    { url: `${SITE_URL}/research/rule-of-40-software`, ...freshMod, changeFrequency: "daily", priority: 0.84 },
    { url: `${SITE_URL}/developers`, changeFrequency: "weekly", priority: 0.75 },
    { url: `${SITE_URL}/mcp`, changeFrequency: "weekly", priority: 0.7 },
    { url: `${SITE_URL}/docs`, changeFrequency: "weekly", priority: 0.7 },
    { url: `${SITE_URL}/research/big-tech-reverse-dcf`, lastModified: new Date("2026-12-19"), changeFrequency: "yearly", priority: 0.7 },
    { url: `${SITE_URL}/research/semiconductors-2x2`, lastModified: new Date("2026-12-19"), changeFrequency: "yearly", priority: 0.7 },
    { url: `${SITE_URL}/research/hidden-dilution`, lastModified: new Date("2026-11-27"), changeFrequency: "yearly", priority: 0.65 },
    { url: `${SITE_URL}/research/buyback-cannibals`, lastModified: new Date("2026-11-27"), changeFrequency: "yearly", priority: 0.65 },
    { url: `${SITE_URL}/about`, changeFrequency: "monthly", priority: 0.5 },
    { url: `${SITE_URL}/contact`, changeFrequency: "monthly", priority: 0.4 },
    { url: `${SITE_URL}/privacy`, changeFrequency: "monthly", priority: 0.3 },
    { url: `${SITE_URL}/terms`, changeFrequency: "monthly", priority: 0.3 },
  ];

  const rankingRoutes: MetadataRoute.Sitemap = RANKING_DEFINITIONS.map((ranking) => ({
    url: `${SITE_URL}/rankings/${ranking.slug}`,
    ...freshMod,
    changeFrequency: "daily",
    priority: 0.88,
  }));

  const lensRoutes: MetadataRoute.Sitemap = DISCOVERY_LENSES.map((lens) => ({
    url: `${SITE_URL}/lenses/${lens.id}`,
    ...freshMod,
    changeFrequency: "daily",
    priority: 0.85,
  }));

  const entryFilingLastModified = (entry?: (typeof entries)[number]): Date | undefined =>
    parseDate(entry?.lastFilingDate);

  // Focus sitemap crawl budget on popular comparisons plus top large-cap peer pairs per sector
  const compareRoutes: MetadataRoute.Sitemap = buildSitemapCompareSlugs(entries).map(
    (slug) => {
      const pairDates = slug
        .toUpperCase()
        .split("-VS-")
        .map((ticker) => entryFilingLastModified(entryByTicker.get(ticker)))
        .filter((d): d is Date => Boolean(d));
      const latestPairFiling = pairDates.length
        ? new Date(Math.max(...pairDates.map((d) => d.getTime())))
        : undefined;
      return {
        url: `${SITE_URL}/compare/${slug}`,
        ...(latestPairFiling ? { lastModified: latestPairFiling } : freshMod),
        changeFrequency: "weekly",
        priority: 0.8,
      };
    }
  );

  const topTickers = [...entries]
    .sort((a, b) => b.marketCap - a.marketCap)
    .slice(0, 150)
    .map((e) => e.ticker);
  const topTickerSet = new Set(topTickers);

  const tickerRoutes: MetadataRoute.Sitemap = tickers.map((t) => {
    const mod = entryLastModified(entryByTicker.get(t));
    return {
      url: `${SITE_URL}/t/${t}`,
      ...(mod ? { lastModified: mod } : {}),
      changeFrequency: topTickerSet.has(t) ? "daily" : "weekly",
      priority: topTickerSet.has(t) ? 0.8 : 0.72,
    };
  });

  // Focus sitemap crawl budget for wedge sub-routes (/sbc, /valuation, /filings) on top 150 issuers by market cap;
  // all other issuers remain accessible and internally linked from their main ticker page.
  const wedgeRoutes: MetadataRoute.Sitemap = topTickers.flatMap((t) => {
    const entry = entryByTicker.get(t);
    const valuationMod = entryLastModified(entry);
    const filingMod = entryFilingLastModified(entry) ?? valuationMod;
    const valuationModField = valuationMod ? { lastModified: valuationMod } : {};
    const filingModField = filingMod ? { lastModified: filingMod } : {};
    return [
      {
        url: `${SITE_URL}/t/${t}/sbc`,
        ...filingModField,
        changeFrequency: "weekly" as const,
        priority: 0.72,
      },
      {
        url: `${SITE_URL}/t/${t}/valuation`,
        ...valuationModField,
        changeFrequency: "weekly" as const,
        priority: 0.72,
      },
      {
        url: `${SITE_URL}/t/${t}/filings`,
        ...filingModField,
        changeFrequency: "weekly" as const,
        priority: 0.7,
      },
      {
        url: `${SITE_URL}/t/${t}/insiders`,
        ...filingModField,
        changeFrequency: "weekly" as const,
        priority: 0.7,
      },
    ];
  });

  // Focus filing diff crawl budget on high-materiality SEC changes; medium diffs remain linked from ticker pages and /feed.
  const filingRoutes: MetadataRoute.Sitemap = recentDiffs
    .filter((diff) => diff.materiality === "High")
    .slice(0, 60)
    .map((diff) => {
      const parsedDate = Date.parse(diff.filingDate);
      return {
        url: `${SITE_URL}/filings/${diff.id}`,
        ...(Number.isFinite(parsedDate) ? { lastModified: new Date(parsedDate) } : {}),
        changeFrequency: "monthly" as const,
        priority: 0.74,
      };
    });

  const sectorRoutes: MetadataRoute.Sitemap = Array.from(
    new Set(entries.map((e) => sectorSlug(e.sector)))
  ).map((slug) => ({
    url: `${SITE_URL}/sectors/${slug}`,
    ...freshMod,
    changeFrequency: "daily",
    priority: 0.82,
  }));

  const weeklyRoutes: MetadataRoute.Sitemap = buildWeeklyRecaps(recentDiffs, recentInsiders, 12).map(
    (recap) => ({
      url: `${SITE_URL}/research/weekly/${recap.weekStart}`,
      lastModified: new Date(recap.weekEnd),
      changeFrequency: "weekly",
      priority: 0.78,
    })
  );

  return [
    ...staticRoutes,
    ...rankingRoutes,
    ...lensRoutes,
    ...sectorRoutes,
    ...weeklyRoutes,
    ...compareRoutes,
    ...filingRoutes,
    ...tickerRoutes,
    ...wedgeRoutes,
  ];
}
