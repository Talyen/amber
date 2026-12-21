import { NextResponse } from "next/server";
import { isOperatingShadowEnabled } from "@/lib/operating-valuation/company-shadow";
import { getSearchIndex } from "@/data/repository";

export const revalidate = 604800;

/**
 * Edge-cached search index across all Neon-backed companies, invalidated on-demand
 * via /api/revalidate whenever filings or valuations publish.
 */
export async function GET() {
  const index = await getSearchIndex();
  // Omit redundant operatingValuation / deprecated operatingValuationShadow (~2 MB)
  // from the internal search index; officialValuation carries the canonical estimate.
  const payload = index.map(({
    operatingValuation: _operatingValuation,
    operatingValuationShadow: _operatingValuationShadow,
    ...entry
  }) => entry);
  return NextResponse.json(payload, {
    headers: {
      "Cache-Control": isOperatingShadowEnabled()
        ? "private, no-store"
        : "public, s-maxage=86400, stale-while-revalidate=86400",
    },
  });
}
