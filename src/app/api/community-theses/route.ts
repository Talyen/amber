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

const getCachedMarketCommunityTheses = unstable_cache(
  async (): Promise<MarketCommunityThesisItem[]> => {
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
      .limit(12);

    if (rows.length === 0) return [];

    const searchIndex = await getFundamentalsIndex();
    const byTicker = new Map(searchIndex.map((e) => [e.ticker, e]));

    return rows.flatMap((row) => {
      if (!row.handle) return [];
      const lens = isScenarioLens(row.lens) ? row.lens : "fcf";
      const entry = byTicker.get(row.ticker);
      const updatedAt = row.updatedAt.toISOString();
      const proj = entry
        ? computePresetExpectedReturn(
            {
              ticker: row.ticker,
              lens,
              revGrowth: row.revGrowth,
              targetMargin: row.targetMargin,
              exitMultiple: row.exitMultiple,
              thesisNote: row.thesisNote,
              updatedAt,
            },
            entry
          )
        : null;
      return [
        {
          ticker: row.ticker,
          companyName: entry?.name ?? row.ticker,
          handle: row.handle,
          avatarIcon: row.avatarIcon,
          lens,
          revGrowth: row.revGrowth,
          targetMargin: row.targetMargin,
          exitMultiple: row.exitMultiple,
          thesisNote: row.thesisNote,
          updatedAt,
          irrPct: proj?.irrPct ?? null,
          fairValueToday: proj?.fairValueToday ?? null,
        },
      ];
    });
  },
  ["amber-community-theses-market-v1"],
  { revalidate: 3600, tags: ["community-theses"] }
);

function getCachedTickerCommunityTheses(ticker: string): Promise<CommunityThesisItem[]> {
  const cachedFetch = unstable_cache(
    async (): Promise<CommunityThesisItem[]> => {
      const db = getDb();
      if (!db) return [];

      const rows = await db
        .select({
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
            eq(userValuationPresets.ticker, ticker),
            eq(userValuationPresets.isPublic, true),
            isNotNull(user.handle)
          )
        )
        .orderBy(desc(userValuationPresets.updatedAt))
        .limit(4);

      return rows.flatMap((row) =>
        row.handle
          ? [
              {
                ...row,
                handle: row.handle,
                lens: isScenarioLens(row.lens) ? row.lens : "fcf",
                updatedAt: row.updatedAt.toISOString(),
              },
            ]
          : []
      );
    },
    ["amber-community-theses-ticker-v1", ticker],
    { revalidate: 3600, tags: ["community-theses"] }
  );
  return cachedFetch();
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
