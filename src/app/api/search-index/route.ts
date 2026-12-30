import { NextResponse } from "next/server";
import { isOperatingShadowEnabled } from "@/lib/operating-valuation/company-shadow";
import { getSearchIndex } from "@/data/repository";
import { compactScenarioBasis } from "@/data/search-index";

export const revalidate = 604800;

/**
 * Edge-cached search index across all Neon-backed companies, invalidated on-demand
 * via /api/revalidate whenever filings or valuations publish.
 */
export async function GET() {
  const index = await getSearchIndex();
  // Omit redundant operatingValuation / deprecated operatingValuationShadow (~2 MB)
  // and scenarioBasis.model (~350 KB, only needed by /portfolio and /presets) from
  // the general search index; officialValuation carries the canonical estimate.
  const payload = index.map(({
    operatingValuation: _operatingValuation,
    operatingValuationShadow: _operatingValuationShadow,
    scenarioBasis,
    ...entry
  }) => ({
    ...entry,
    scenarioBasis: compactScenarioBasis(scenarioBasis, { omitModel: true }),
  }));
  return NextResponse.json(payload, {
    headers: {
      "Cache-Control": isOperatingShadowEnabled()
        ? "private, no-store"
        : "public, max-age=3600, s-maxage=604800, stale-while-revalidate=604800",
    },
  });
}
