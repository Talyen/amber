import { unstable_cache } from "next/cache";
import { and, desc, eq, isNotNull } from "drizzle-orm";
import { getDb } from "@/db";
import { user, userValuationPresets } from "@/db/schema";
import { getFundamentalsIndex } from "@/data/repository";
import { isScenarioLens } from "@/lib/finance";
import {
  computePresetExpectedReturn,
  type CommunityThesisItem,
} from "@/lib/valuation-presets";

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
// revalidateTag("community-theses") on every public thesis or profile edit) instead of
// creating a separate Data Cache entry for every visited ticker.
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

export const getCachedMarketCommunityTheses = unstable_cache(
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

export async function getCachedTickerCommunityTheses(ticker: string): Promise<CommunityThesisItem[]> {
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
