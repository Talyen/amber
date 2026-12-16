import { NextResponse } from "next/server";
import {
  fetchCuratedNews,
  getCachedMarketNews,
  type HeadlineItem,
  type TrendingTickerItem,
} from "@/lib/market-news";

export type { HeadlineItem, TrendingTickerItem };

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const rawTickers = searchParams.get("tickers");

  try {
    const hasCustomTickers = Boolean(rawTickers && rawTickers.trim().length > 0);
    const data = hasCustomTickers
      ? await fetchCuratedNews(rawTickers)
      : await getCachedMarketNews();

    return NextResponse.json(data, {
      headers: {
        "Cache-Control": hasCustomTickers
          ? "public, s-maxage=1800, stale-while-revalidate=3600"
          : "public, s-maxage=3600, stale-while-revalidate=14400",
      },
    });
  } catch {
    return NextResponse.json({ error: "Could not load market headlines." }, {
      status: 503, headers: { "Cache-Control": "no-store" },
    });
  }
}
