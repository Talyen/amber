import { NextResponse } from "next/server";
import { getCompanyFilingDiffs } from "@/data/repository";

const INVALID_CACHE_HEADERS = { "Cache-Control": "public, s-maxage=3600" };

export async function GET(_request: Request, { params }: { params: Promise<{ ticker: string }> }) {
  const { ticker } = await params;
  if (!/^[A-Z0-9.-]{1,10}$/i.test(ticker)) {
    return NextResponse.json({ error: "Ticker not found." }, { status: 404, headers: INVALID_CACHE_HEADERS });
  }

  const diffs = await getCompanyFilingDiffs(ticker);
  if (!diffs) {
    return NextResponse.json({ error: "Ticker not found." }, { status: 404, headers: INVALID_CACHE_HEADERS });
  }

  return NextResponse.json(diffs, {
    headers: { "Cache-Control": "public, max-age=3600, s-maxage=86400, stale-while-revalidate=86400" },
  });
}
