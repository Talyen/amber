import { NextResponse } from "next/server";
import { isOperatingShadowEnabled } from "@/lib/operating-valuation/company-shadow";
import { getSearchIndex } from "@/data/repository";

export const revalidate = 86400;

/**
 * Edge-cached search index across all Neon-backed companies, invalidated on-demand
 * via /api/revalidate whenever filings or valuations publish.
 */
export async function GET() {
  const index = await getSearchIndex();
  return NextResponse.json(index, {
    headers: {
      "Cache-Control": isOperatingShadowEnabled()
        ? "private, no-store"
        : "public, s-maxage=86400, stale-while-revalidate=86400",
    },
  });
}
