import { NextResponse } from "next/server";
import { getCompactSearchIndex } from "@/data/repository";

export const revalidate = 604800;

/**
 * Slim edge-cached search index for Cmd+K navigation (omits scenarioBasis & sector-only ratios).
 */
export async function GET() {
  const index = await getCompactSearchIndex();
  return NextResponse.json(index, {
    headers: {
      "Cache-Control": "public, max-age=3600, s-maxage=604800, stale-while-revalidate=604800",
    },
  });
}
