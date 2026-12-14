import type { MetadataRoute } from "next";
import { getFundamentalsIndex, getRecentFilingDiffs } from "@/data/repository";
import { canonicalComparisonSlug, POPULAR_COMPARE_SLUGS, resolveComparisonTickers } from "@/lib/compare";
import { sectorSlug } from "@/lib/agentic-data";
import { DISCOVERY_LENSES } from "@/lib/insights";
import { RANKING_DEFINITIONS } from "@/lib/rankings";
import { SITE_URL } from "@/lib/site";

export const revalidate = 86400;

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const [entries, recentDiffs] = await Promise.all([
    getFundamentalsIndex(),
    getRecentFilingDiffs(200),
  ]);
  const tickers = entries.map((entry) => entry.ticker);

  const staticRoutes: MetadataRoute.Sitemap = [
    { url: SITE_URL, changeFrequency: "daily", priority: 1.0 },
    { url: `${SITE_URL}/feed`, changeFrequency: "daily", priority: 0.95 },
    { url: `${SITE_URL}/rankings`, changeFrequency: "daily", priority: 0.92 },
    { url: `${SITE_URL}/reverse-dcf-calculator`, changeFrequency: "weekly", priority: 0.9 },
    { url: `${SITE_URL}/compare`, changeFrequency: "weekly", priority: 0.9 },
    { url: `${SITE_URL}/portfolio`, changeFrequency: "weekly", priority: 0.9 },
    { url: `${SITE_URL}/arena`, changeFrequency: "daily", priority: 0.9 },
    { url: `${SITE_URL}/developers`, changeFrequency: "weekly", priority: 0.75 },
    { url: `${SITE_URL}/mcp`, changeFrequency: "weekly", priority: 0.7 },
    { url: `${SITE_URL}/docs`, changeFrequency: "weekly", priority: 0.7 },
    { url: `${SITE_URL}/research/hidden-dilution`, lastModified: new Date("2026-11-27"), changeFrequency: "yearly", priority: 0.65 },
    { url: `${SITE_URL}/research/buyback-cannibals`, lastModified: new Date("2026-11-27"), changeFrequency: "yearly", priority: 0.65 },
    { url: `${SITE_URL}/about`, changeFrequency: "monthly", priority: 0.5 },
    { url: `${SITE_URL}/contact`, changeFrequency: "monthly", priority: 0.4 },
    { url: `${SITE_URL}/privacy`, changeFrequency: "monthly", priority: 0.3 },
    { url: `${SITE_URL}/terms`, changeFrequency: "monthly", priority: 0.3 },
  ];

  const rankingRoutes: MetadataRoute.Sitemap = RANKING_DEFINITIONS.map((ranking) => ({
    url: `${SITE_URL}/rankings/${ranking.slug}`,
    changeFrequency: "daily",
    priority: 0.88,
  }));

  const lensRoutes: MetadataRoute.Sitemap = DISCOVERY_LENSES.map((lens) => ({
    url: `${SITE_URL}/lenses/${lens.id}`,
    changeFrequency: "daily",
    priority: 0.85,
  }));

  // Programmatically generate 250+ high-intent same-sector peer comparison URLs
  const available = new Set(tickers);
  const compareSlugSet = new Set<string>(
    POPULAR_COMPARE_SLUGS.filter((slug) => resolveComparisonTickers(slug, available).length > 0)
  );
  const bySector = new Map<string, (typeof entries)[number][]>();
  for (const e of entries) {
    const list = bySector.get(e.sector) ?? [];
    list.push(e);
    bySector.set(e.sector, list);
  }
  for (const [, sectorList] of bySector) {
    const top = [...sectorList]
      .sort((a, b) => b.marketCap - a.marketCap)
      .slice(0, 12);
    for (let i = 0; i < top.length; i++) {
      for (let j = i + 1; j < Math.min(top.length, i + 4); j++) {
        const slug = canonicalComparisonSlug([top[i].ticker, top[j].ticker]);
        compareSlugSet.add(slug);
      }
    }
  }

  const compareRoutes: MetadataRoute.Sitemap = [...compareSlugSet].map(
    (slug) => ({
      url: `${SITE_URL}/compare/${slug}`,
      changeFrequency: "weekly",
      priority: 0.8,
    })
  );

  const topTickerSet = new Set(
    [...entries]
      .sort((a, b) => b.marketCap - a.marketCap)
      .slice(0, 150)
      .map((e) => e.ticker)
  );

  const tickerRoutes: MetadataRoute.Sitemap = tickers.map((t) => ({
    url: `${SITE_URL}/t/${t}`,
    changeFrequency: topTickerSet.has(t) ? "daily" : "weekly",
    priority: 0.75,
  }));

  // Index high-intent wedge sub-routes (/sbc, /valuation, /filings) across all covered issuers
  const wedgeRoutes: MetadataRoute.Sitemap = tickers.flatMap((t) => [
    {
      url: `${SITE_URL}/t/${t}/sbc`,
      changeFrequency: "weekly" as const,
      priority: topTickerSet.has(t) ? 0.72 : 0.65,
    },
    {
      url: `${SITE_URL}/t/${t}/valuation`,
      changeFrequency: "weekly" as const,
      priority: topTickerSet.has(t) ? 0.72 : 0.65,
    },
    {
      url: `${SITE_URL}/t/${t}/filings`,
      changeFrequency: topTickerSet.has(t) ? "daily" : "weekly",
      priority: topTickerSet.has(t) ? 0.7 : 0.62,
    },
  ]);

  const filingRoutes: MetadataRoute.Sitemap = recentDiffs
    .filter((diff) => diff.materiality === "High" || diff.materiality === "Medium")
    .map((diff) => {
      const parsedDate = Date.parse(diff.filingDate);
      return {
        url: `${SITE_URL}/filings/${diff.id}`,
        ...(Number.isFinite(parsedDate) ? { lastModified: new Date(parsedDate) } : {}),
        changeFrequency: "monthly" as const,
        priority: diff.materiality === "High" ? 0.74 : 0.64,
      };
    });

  const sectorRoutes: MetadataRoute.Sitemap = Array.from(
    new Set(entries.map((e) => sectorSlug(e.sector)))
  ).map((slug) => ({
    url: `${SITE_URL}/sectors/${slug}`,
    changeFrequency: "daily",
    priority: 0.82,
  }));

  return [
    ...staticRoutes,
    ...rankingRoutes,
    ...lensRoutes,
    ...sectorRoutes,
    ...compareRoutes,
    ...filingRoutes,
    ...tickerRoutes,
    ...wedgeRoutes,
  ];
}
