import { NextResponse } from "next/server";
import { getComparisonEntries } from "@/data/repository";

export const revalidate = 604800;

/**
 * Slim edge-cached catalog for CompareStudio (omits scenarioBasis and full officialValuation).
 */
export async function GET() {
  const entries = await getComparisonEntries();
  return NextResponse.json(entries, {
    headers: {
      "Cache-Control": "public, max-age=3600, s-maxage=604800, stale-while-revalidate=604800",
    },
  });
}
