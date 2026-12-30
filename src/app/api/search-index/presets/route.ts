import { NextResponse } from "next/server";
import { getFundamentalsIndex } from "@/data/repository";
import { compactScenarioBasis } from "@/data/search-index";
import type { PresetValuationEntry } from "@/lib/valuation-presets";

export const revalidate = 604800;

/**
 * Slim edge-cached scenario basis catalog for SignalIndex saved presets
 * (omits officialValuation and screener display fields).
 */
export async function GET() {
  const index = await getFundamentalsIndex();
  const payload: PresetValuationEntry[] = index.map((entry) => ({
    ticker: entry.ticker,
    ...(entry.revenueCagr !== undefined ? { revenueCagr: entry.revenueCagr } : {}),
    scenarioBasis: compactScenarioBasis(entry.scenarioBasis),
  }));
  return NextResponse.json(payload, {
    headers: {
      "Cache-Control": "public, max-age=3600, s-maxage=604800, stale-while-revalidate=604800",
    },
  });
}
