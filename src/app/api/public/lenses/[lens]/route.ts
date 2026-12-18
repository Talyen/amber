import { apiError, servePublicApi } from "@/lib/public-api";
import { getPublicScreener } from "@/data/public-market";
import { prefersMarkdown } from "@/lib/http-accept";
import { buildLensDetail, findLens, formatLensMarkdown } from "@/lib/lens-agent";

export async function GET(request: Request, { params }: { params: Promise<{ lens: string }> }) {
  return servePublicApi(request, async () => {
    const lens = findLens((await params).lens);
    if (!lens) {
      return apiError(404, "lens_not_found", "No screener lens has that name.", "List lenses at /api/v1/lenses.");
    }
    const url = new URL(request.url);
    const rawLimit = url.searchParams.get("limit");
    const limit = rawLimit === null ? 20 : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      return apiError(400, "invalid_limit", "limit must be a whole number from 1 to 50.", "Omit limit for 20 companies.");
    }
    const { result } = await getPublicScreener({ lens: lens.id, limit }, "lens");
    const detail = buildLensDetail(lens, result);
    const headers = { Link: `</lenses/${lens.id}>; rel="canonical"` };
    const format = url.searchParams.get("format");
    if (format === "markdown" || (format !== "json" && prefersMarkdown(request.headers.get("accept")))) {
      return new Response(formatLensMarkdown(detail), { headers: { ...headers, "Content-Type": "text/markdown; charset=utf-8" } });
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
