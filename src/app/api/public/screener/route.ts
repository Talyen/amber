import { apiError, servePublicApi } from "@/lib/public-api";
import { getPublicLensContext } from "@/data/public-market";
import { getSearchIndex } from "@/data/repository";
import { parseAgentScreenerFilters, screenCompaniesForAgent, sectorSlug } from "@/lib/agentic-data";
import { SITE_URL } from "@/lib/site";

export async function GET(request: Request) {
  return servePublicApi(request, async () => {
    const { searchParams } = new URL(request.url);
    const parsed = parseAgentScreenerFilters((key) => searchParams.get(key) ?? undefined, "query");
    if ("error" in parsed) {
      return apiError(400, "invalid_screener_filter", parsed.error, "Check /openapi.json for supported filters and numeric bounds.");
    }
    const { filters } = parsed;
    const [entries, lensContext] = await Promise.all([getSearchIndex(), getPublicLensContext(filters.lens)]);
    const result = screenCompaniesForAgent(entries, filters, lensContext);

    const explore = new URL(SITE_URL);
    if (filters.lens) explore.searchParams.set("lens", filters.lens);
    if (filters.sector) {
      const sector = filters.sector.toLowerCase();
      const match = entries.find(e => e.sector.toLowerCase() === sector || sectorSlug(e.sector) === sector);
      explore.searchParams.set("sector", match?.sector ?? filters.sector);
    }
    for (const [key, value] of Object.entries({
      fcf: filters.minTrueFcfMargin, sbc: filters.maxSbcPct, imp: filters.maxImpliedCagr,
      dil: filters.maxDilution, cap: filters.minMarketCapB,
    })) {
      if (value !== undefined) explore.searchParams.set(key, String(value));
    }
    return Response.json({
        ...result,
        explore_url: explore.href,
        attribution: `SEC EDGAR verified screener via Amber (${SITE_URL})`,
    });
  });
}

export {
  publicApiMethodNotAllowed as POST,
  publicApiMethodNotAllowed as PUT,
  publicApiMethodNotAllowed as PATCH,
  publicApiMethodNotAllowed as DELETE,
  publicApiOptions as OPTIONS,
} from "@/lib/public-api";
