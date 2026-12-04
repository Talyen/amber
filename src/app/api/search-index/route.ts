import { connection, NextResponse } from "next/server";
import { isOperatingShadowEnabled } from "@/lib/operating-valuation/company-shadow";
import { getSearchIndex } from "@/data/repository";

/**
 * Allow daily valuation publications to reach every edge within the refresh verification window.
 */
export async function GET() {
  await connection();
  const index = await getSearchIndex();
  return NextResponse.json(index, {
    headers: {
      "Cache-Control": isOperatingShadowEnabled() ? "private, no-store" : "public, max-age=0, s-maxage=60, must-revalidate",
    },
  });
}
