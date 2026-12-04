import { NextResponse } from "next/server";
import { getFundamentalsIndex } from "@/data/repository";
import { toCommandSearchEntry } from "@/lib/company-search";

export const revalidate = 86400;

/**
 * Slim edge-cached search index for Cmd+K navigation (omits scenarioBasis & sector-only ratios).
 */
export async function GET() {
  const index = await getFundamentalsIndex();
  return NextResponse.json(index.map(toCommandSearchEntry), {
    headers: {
      "Cache-Control": "public, s-maxage=86400, stale-while-revalidate=86400",
    },
  });
}
