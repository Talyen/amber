import { apiError, servePublicApi } from "@/lib/public-api";
import { getPublicScreener } from "@/data/public-market";
import { parseAgentScreenerFilters } from "@/lib/agentic-data";
import { formatScreenerCsv } from "@/lib/company-csv";
import { SITE_URL } from "@/lib/site";

export async function GET(request: Request) {
  return servePublicApi(request, async () => {
    const { searchParams } = new URL(request.url);
    const parsed = parseAgentScreenerFilters((key) => searchParams.get(key) ?? undefined, "query");
    if ("error" in parsed) {
      return apiError(400, "invalid_screener_filter", parsed.error, "Check /openapi.json for supported filters and numeric bounds.");
    }
    const { filters } = parsed;
    const { result, sector } = await getPublicScreener(filters);

    if (searchParams.get("format") === "csv") {
      return new Response(formatScreenerCsv(result.companies), {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          Link: `<${SITE_URL}/>; rel="canonical"`,
        },
      });
    }

    const explore = new URL(SITE_URL);
    if (filters.lens) explore.searchParams.set("lens", filters.lens);
    if (sector) explore.searchParams.set("sector", sector);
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
