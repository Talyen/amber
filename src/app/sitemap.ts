import type { MetadataRoute } from "next";
import { getFundamentalsIndex } from "@/data/repository";
import { canonicalComparisonSlug, POPULAR_COMPARE_SLUGS, resolveComparisonTickers } from "@/lib/compare";
import { sectorSlug } from "@/lib/agentic-data";
import { DISCOVERY_LENSES } from "@/lib/insights";
import { SITE_URL } from "@/lib/site";

export const revalidate = 86400;

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const entries = await getFundamentalsIndex();
  const tickers = entries.map((entry) => entry.ticker);

  const staticRoutes: MetadataRoute.Sitemap = [
    { url: SITE_URL, changeFrequency: "daily", priority: 1.0 },
    { url: `${SITE_URL}/feed`, changeFrequency: "daily", priority: 0.95 },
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

  // Index high-intent wedge sub-routes (/sbc, /valuation, /filings) for top 150 issuers by market cap
  const topWedgeTickers = [...entries]
    .sort((a, b) => b.marketCap - a.marketCap)
    .slice(0, 150)
    .map((e) => e.ticker);
  const topTickerSet = new Set(topWedgeTickers);

  const tickerRoutes: MetadataRoute.Sitemap = tickers.map((t) => ({
    url: `${SITE_URL}/t/${t}`,
    changeFrequency: topTickerSet.has(t) ? "daily" : "weekly",
    priority: 0.75,
  }));
  const wedgeRoutes: MetadataRoute.Sitemap = topWedgeTickers.flatMap((t) => [
    {
      url: `${SITE_URL}/t/${t}/sbc`,
      changeFrequency: "weekly" as const,
      priority: 0.72,
    },
    {
      url: `${SITE_URL}/t/${t}/valuation`,
      changeFrequency: "weekly" as const,
      priority: 0.72,
    },
    {
      url: `${SITE_URL}/t/${t}/filings`,
      changeFrequency: "daily" as const,
      priority: 0.7,
    },
  ]);

  const sectorRoutes: MetadataRoute.Sitemap = Array.from(
    new Set(entries.map((e) => sectorSlug(e.sector)))
  ).map((slug) => ({
    url: `${SITE_URL}/sectors/${slug}`,
    changeFrequency: "daily",
    priority: 0.82,
  }));

  return [
    ...staticRoutes,
    ...lensRoutes,
    ...sectorRoutes,
    ...compareRoutes,
    ...tickerRoutes,
    ...wedgeRoutes,
  ];
}
