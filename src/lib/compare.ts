import type { SearchIndexEntry } from "../data/search-index.ts";
import { ESTABLISHED_COMPARISON_SLUGS } from "./established-comparison-slugs.ts";

type ComparisonValuation =
  | { status: "unavailable"; reason: string }
  | { status: "valued"; fairValue: number; fiveYearTarget: number; valuationDate: string; price?: number; upside?: number };

export function toComparisonValuation(value: NonNullable<SearchIndexEntry["officialValuation"]>): ComparisonValuation {
  if (value.status === "unavailable") return { status: value.status, reason: value.reason };
  const { status, fairValue, fiveYearTarget, valuationDate, comparison } = value;
  return { status, fairValue, fiveYearTarget, valuationDate, price: comparison.price, upside: comparison.upside };
}

export function toComparisonEntry(entry: SearchIndexEntry) {
  const {
    ticker, name, sector, marketCap, revenue, sbc, sbcPctRevenue,
    netDilutionCagr, impliedCagr, salesGrowth, scenarioBasis,
  } = entry;
  return {
    ticker, name, sector, marketCap, revenue, sbc,
    sbcPctRevenue: revenue > 0 ? sbcPctRevenue : null,
    netDilutionCagr, impliedCagr, salesGrowth,
    ...(entry.officialValuation ? { officialValuation: toComparisonValuation(entry.officialValuation) } : {}),
    reportedFcf: scenarioBasis.equityLensOnly ? null : entry.reportedFcf,
    trueFcf: scenarioBasis.equityLensOnly ? null : entry.trueFcf,
    trueFcfMargin: scenarioBasis.equityLensOnly || revenue <= 0 ? null : entry.trueFcfMargin,
  };
}

export type ComparisonEntry = ReturnType<typeof toComparisonEntry>;

export const MAX_COMPARE_TICKERS = 5;
export const DEFAULT_COMPARE_TICKERS = ["NVDA", "GOOGL", "AMZN", "MSFT", "META"];

export const POPULAR_COMPARE_SLUGS = [
  "NVDA-vs-AMD",
  "PLTR-vs-SNOW",
  "AAPL-vs-MSFT",
  "V-vs-MA",
  "COST-vs-WMT",
  "AMZN-vs-GOOGL",
  "META-vs-NFLX",
  "CRWD-vs-PANW",
  "SNOW-vs-DDOG",
  "UBER-vs-ABNB",
  "CRM-vs-NOW",
  "HD-vs-LOW",
  "AVGO-vs-NVDA",
  "SHOP-vs-AMZN",
  "ADBE-vs-INTU",
  "KO-vs-PEP",
];

const preferredPairSlugs = new Map(
  [...ESTABLISHED_COMPARISON_SLUGS, ...POPULAR_COMPARE_SLUGS].map((slug) => [
    slug.split("-vs-").sort().join("-vs-"),
    slug,
  ])
);

export function canonicalComparisonSlug(tickers: readonly string[]): string {
  if (tickers.length !== 2) return tickers.join("-vs-");
  const alphabetical = [...tickers].sort().join("-vs-");
  return preferredPairSlugs.get(alphabetical) ?? alphabetical;
}

export function resolveComparisonTickers(
  slug: string,
  available: Pick<ReadonlySet<string>, "has">
): string[] {
  const tickers = slug.split(/-vs-/i).map((ticker) => ticker.trim().toUpperCase());
  if (tickers.length < 2 || tickers.length > MAX_COMPARE_TICKERS || new Set(tickers).size !== tickers.length) {
    return [];
  }
  return tickers.every((ticker) => available.has(ticker)) ? tickers : [];
}

/** Deterministic list of popular + same-sector peer comparisons shared by sitemap and prebuild. */
export function buildSitemapCompareSlugs(
  entries: readonly { ticker: string; sector: string; marketCap: number }[]
): string[] {
  const available = new Set(entries.map((entry) => entry.ticker));
  const compareSlugSet = new Set<string>(
    POPULAR_COMPARE_SLUGS.filter((slug) => resolveComparisonTickers(slug, available).length > 0)
  );
  const bySector = new Map<string, { ticker: string; marketCap: number }[]>();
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
        compareSlugSet.add(canonicalComparisonSlug([top[i].ticker, top[j].ticker]));
      }
    }
  }
  return [...compareSlugSet];
}
