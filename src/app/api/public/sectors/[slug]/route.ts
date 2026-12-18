import { apiError, servePublicApi } from "@/lib/public-api";
import { getSectorRows } from "@/data/public-market";
import { prefersMarkdown } from "@/lib/http-accept";
import { buildSectorDetail, findSector, formatSectorMarkdown } from "@/lib/sector-benchmarks";

export async function GET(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  return servePublicApi(request, async () => {
    const { slug } = await params;
    const rows = await getSectorRows();
    const sector = findSector(rows, decodeURIComponent(slug));
    if (!sector) {
      return apiError(404, "sector_not_found", `No covered sector matches "${slug}".`,
        "List sectors and their slugs at /api/v1/sectors.");
    }
    const url = new URL(request.url);
    const ticker = url.searchParams.get("ticker")?.trim() || undefined;
    const detail = buildSectorDetail(rows, sector, ticker);
    if (ticker && !("company_vs_median" in detail)) {
      return apiError(404, "ticker_not_in_sector", `${ticker.toUpperCase()} is not a covered ${sector} company.`,
        "Omit ticker, or find the company's sector_slug at /api/v1/t/{ticker}.");
    }
    const headers = { Link: `</sectors/${detail.sector_slug}>; rel="canonical"` };
    const format = url.searchParams.get("format");
    if (format === "markdown" || (format !== "json" && prefersMarkdown(request.headers.get("accept")))) {
      return new Response(formatSectorMarkdown(detail), { headers: { ...headers, "Content-Type": "text/markdown; charset=utf-8" } });
    }
    return Response.json(detail, { headers });
  }, "Accept");
}

export {
  publicApiMethodNotAllowed as POST,
  publicApiMethodNotAllowed as PUT,
  publicApiMethodNotAllowed as PATCH,
  publicApiMethodNotAllowed as DELETE,
  publicApiOptions as OPTIONS,
} from "@/lib/public-api";
