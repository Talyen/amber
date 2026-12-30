import { NextResponse } from "next/server";
import { getSearchIndex } from "@/data/repository";
import { toExploreEntry } from "@/data/search-index";
import { isOperatingShadowEnabled } from "@/lib/operating-valuation/company-shadow";

export const revalidate = 604800;

export async function GET() {
  const entries = await getSearchIndex();
  return NextResponse.json(entries.map(toExploreEntry), {
    headers: {
      "Cache-Control": isOperatingShadowEnabled()
        ? "private, no-store"
        : "public, max-age=3600, s-maxage=604800, stale-while-revalidate=604800",
    },
  });
}
