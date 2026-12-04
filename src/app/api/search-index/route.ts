import { connection, NextResponse } from "next/server";
import { isOperatingShadowEnabled } from "@/lib/operating-valuation/company-shadow";
import { getSearchIndex } from "@/data/repository";

/**
 * Full edge-cached search index across all Neon-backed companies.
 */
export async function GET() {
  await connection();
  const index = await getSearchIndex();
  return NextResponse.json(index, {
    headers: {
      "Cache-Control": isOperatingShadowEnabled() ? "private, no-store" : "public, s-maxage=86400, stale-while-revalidate=86400",
    },
  });
}
