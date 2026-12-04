import type { NextRequest } from "next/server";
import { getFundamentalsIndex } from "@/data/repository";
import { canonicalComparisonSlug, resolveComparisonTickers } from "@/lib/compare";

export async function GET(request: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const entries = await getFundamentalsIndex();
  const tickers = resolveComparisonTickers(slug, new Set(entries.map(({ ticker }) => ticker)));
  const target = canonicalComparisonSlug(tickers);
  if (tickers.length !== 2 || slug === target) {
    return new Response(null, { status: 404 });
  }

  return new Response(null, {
    status: 308,
    headers: { Location: `/compare/${target}${request.nextUrl.search}` },
  });
}
