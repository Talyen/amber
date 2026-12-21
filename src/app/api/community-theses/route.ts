import { unstable_cache } from "next/cache";
import { isScenarioLens } from "@/lib/finance";
import { and, desc, eq, isNotNull } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { user, userValuationPresets } from "@/db/schema";
import { getFundamentalsIndex } from "@/data/repository";
import {
  computePresetExpectedReturn,
  type CommunityThesisItem,
} from "@/lib/valuation-presets";

// Authors can revoke publication. Only cache in the tagged server cache
// invalidated by profile and thesis edits, never at a browser or shared edge.
const CACHE_HEADERS = { "Cache-Control": "private, no-store" };

export interface MarketCommunityThesisItem extends CommunityThesisItem {
  ticker: string;
  companyName: string;
  irrPct: number | null;
  fairValueToday: number | null;
}

interface CachedPublicThesisRow extends CommunityThesisItem {
  ticker: string;
}

// Cache one compact list of public theses (invalidated on-demand via
// revalidateTag("community-theses") on every profile or thesis edit) instead of
// creating a separate hourly Data Cache entry for every visited ticker.
const getCachedAllPublicTheses = unstable_cache(
  async (): Promise<CachedPublicThesisRow[]> => {
    const db = getDb();
    if (!db) return [];

    const rows = await db
      .select({
        ticker: userValuationPresets.ticker,
        handle: user.handle,
        avatarIcon: user.avatarIcon,
        lens: userValuationPresets.lens,
        revGrowth: userValuationPresets.revGrowth,
        targetMargin: userValuationPresets.targetMargin,
        exitMultiple: userValuationPresets.exitMultiple,
        thesisNote: userValuationPresets.thesisNote,
        updatedAt: userValuationPresets.updatedAt,
      })
      .from(userValuationPresets)
      .innerJoin(user, eq(user.id, userValuationPresets.userId))
      .where(
        and(
          eq(userValuationPresets.isPublic, true),
          isNotNull(user.handle)
        )
      )
      .orderBy(desc(userValuationPresets.updatedAt))
      .limit(500);

    return rows.flatMap((row) =>
      row.handle
        ? [
            {
              ticker: row.ticker,
              handle: row.handle,
              avatarIcon: row.avatarIcon,
              lens: isScenarioLens(row.lens) ? row.lens : "fcf",
              revGrowth: row.revGrowth,
              targetMargin: row.targetMargin,
              exitMultiple: row.exitMultiple,
              thesisNote: row.thesisNote,
              updatedAt: row.updatedAt.toISOString(),
            },
          ]
        : []
    );
  },
  ["amber-community-theses-all-v1"],
  { revalidate: 604800, tags: ["community-theses"] }
);

const getCachedMarketCommunityTheses = unstable_cache(
  async (): Promise<MarketCommunityThesisItem[]> => {
    const rows = (await getCachedAllPublicTheses()).slice(0, 12);
    if (rows.length === 0) return [];

    const searchIndex = await getFundamentalsIndex();
    const byTicker = new Map(searchIndex.map((e) => [e.ticker, e]));

    return rows.map((row) => {
      const entry = byTicker.get(row.ticker);
      const proj = entry
        ? computePresetExpectedReturn(
            {
              ticker: row.ticker,
              lens: row.lens,
              revGrowth: row.revGrowth,
              targetMargin: row.targetMargin,
              exitMultiple: row.exitMultiple,
              thesisNote: row.thesisNote,
              updatedAt: row.updatedAt,
            },
            entry
          )
        : null;
      return {
        ticker: row.ticker,
        companyName: entry?.name ?? row.ticker,
        handle: row.handle,
        avatarIcon: row.avatarIcon,
        lens: row.lens,
        revGrowth: row.revGrowth,
        targetMargin: row.targetMargin,
        exitMultiple: row.exitMultiple,
        thesisNote: row.thesisNote,
        updatedAt: row.updatedAt,
        irrPct: proj?.irrPct ?? null,
        fairValueToday: proj?.fairValueToday ?? null,
      };
    });
  },
  ["amber-community-theses-market-v2"],
  { revalidate: 604800, tags: ["community-theses", "companies"] }
);

async function getCachedTickerCommunityTheses(ticker: string): Promise<CommunityThesisItem[]> {
  const rows = await getCachedAllPublicTheses();
  const out: CommunityThesisItem[] = [];
  for (const { ticker: rowTicker, ...item } of rows) {
    if (rowTicker === ticker) {
      out.push(item);
      if (out.length === 4) break;
    }
  }
  return out;
}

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
