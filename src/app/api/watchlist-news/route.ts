import { NextResponse } from "next/server";
import {
  fetchCuratedNews,
  type HeadlineItem,
  type TrendingTickerItem,
} from "@/lib/market-news";

export type { HeadlineItem, TrendingTickerItem };

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const rawTickers = searchParams.get("tickers") ?? "";
  const canonicalTickers = [
    ...new Set(
      rawTickers
        .split(",")
        .map((t) => t.trim().toUpperCase())
        .filter((t) => /^[A-Z0-9.-]{1,10}$/.test(t))
    ),
  ]
    .sort()
    .slice(0, 14)
    .join(",");

  try {
    const hasCustomTickers = canonicalTickers.length > 0;
    // CDN Cache-Control below handles caching for free; calling fetchCuratedNews
    // directly avoids 4-hourly ISR Data Cache writes.
    const data = await fetchCuratedNews(hasCustomTickers ? canonicalTickers : null);

    return NextResponse.json(data, {
      headers: {
        "Cache-Control": hasCustomTickers
          ? "public, max-age=900, s-maxage=1800, stale-while-revalidate=3600"
          : "public, max-age=900, s-maxage=3600, stale-while-revalidate=14400",
      },
    });
  } catch {
    return NextResponse.json({ error: "Could not load market headlines." }, {
      status: 503, headers: { "Cache-Control": "no-store" },
    });
  }
}
