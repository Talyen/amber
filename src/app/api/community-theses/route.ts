import { NextResponse } from "next/server";
import {
  getCachedMarketCommunityTheses,
  getCachedTickerCommunityTheses,
  type MarketCommunityThesisItem,
} from "@/data/community-theses";

export type { MarketCommunityThesisItem };

// Authors can revoke publication. Only cache in the tagged server cache
// invalidated by profile and thesis edits, never at a browser or shared edge.
const CACHE_HEADERS = { "Cache-Control": "private, no-store" };

export async function GET(request: Request) {
  const rawTicker = new URL(request.url).searchParams.get("ticker")?.trim().toUpperCase();

  if (!rawTicker) {
    const theses = await getCachedMarketCommunityTheses();
    return NextResponse.json(theses, { headers: CACHE_HEADERS });
  }

  if (!/^[A-Z0-9.-]{1,10}$/.test(rawTicker)) {
    return NextResponse.json({ error: "Invalid ticker." }, { status: 400, headers: CACHE_HEADERS });
  }

  const theses = await getCachedTickerCommunityTheses(rawTicker);
  return NextResponse.json(theses, { headers: CACHE_HEADERS });
}
