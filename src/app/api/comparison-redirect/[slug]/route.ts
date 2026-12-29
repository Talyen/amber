import type { NextRequest } from "next/server";
import { getAllTickers } from "@/data/repository";
import { canonicalComparisonSlug, resolveComparisonTickers } from "@/lib/compare";

export async function GET(request: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const tickers = resolveComparisonTickers(
    slug,
    new Set(await getAllTickers({ omitGlobalCompaniesTag: true }))
  );
  const target = canonicalComparisonSlug(tickers);
  if (tickers.length !== 2 || slug === target) {
    return new Response(null, {
      status: 404,
      headers: { "Cache-Control": "public, s-maxage=3600" },
    });
  }

  return new Response(null, {
    status: 308,
    headers: {
      Location: `/compare/${target}${request.nextUrl.search}`,
      "Cache-Control": "public, max-age=86400, s-maxage=604800",
    },
  });
}
