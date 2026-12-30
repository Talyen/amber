import { NextResponse } from "next/server";
import { getPortfolioEntries } from "@/data/repository";

export const revalidate = 604800;

/**
 * Edge-cached portfolio catalog for PortfolioAnalyzer so /portfolio only embeds
 * starter holdings in SSR HTML and loads the full universe on demand.
 */
export async function GET() {
  const data = await getPortfolioEntries();
  return NextResponse.json(data, {
    headers: {
      "Cache-Control": "public, max-age=3600, s-maxage=604800, stale-while-revalidate=604800",
    },
  });
}
