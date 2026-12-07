import { NextResponse } from "next/server";
import { getCompanySnapshot } from "@/data/repository";

export async function GET(_request: Request, { params }: { params: Promise<{ ticker: string }> }) {
  const { ticker } = await params;
  if (!/^[A-Z0-9.-]{1,10}$/i.test(ticker)) return NextResponse.json({ error: "Ticker not found." }, { status: 404 });

  const company = await getCompanySnapshot(ticker);
  if (!company) return NextResponse.json({ error: "Ticker not found." }, { status: 404 });

  return NextResponse.json(company.filingDiffs, {
    headers: { "Cache-Control": "public, max-age=0, s-maxage=3600, stale-while-revalidate=86400" },
  });
}
