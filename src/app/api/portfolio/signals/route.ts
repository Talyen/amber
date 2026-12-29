import { NextResponse } from "next/server";
import { getFilingDiffsForTickers, getInsiderTradesForTickers } from "@/data/repository";
import { MAX_PORTFOLIO_HOLDINGS } from "@/lib/portfolio-link";

const PORTFOLIO_SIGNALS_HEADERS = {
  "Cache-Control": "public, max-age=3600, s-maxage=86400, stale-while-revalidate=86400",
};

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const raw = searchParams.get("tickers") ?? "";
  const tickers = [
    ...new Set(
      raw
        .split(",")
        .map((t) => t.trim().toUpperCase())
        .filter((t) => /^[A-Z0-9.-]{1,10}$/.test(t))
    ),
  ]
    .slice(0, MAX_PORTFOLIO_HOLDINGS)
    .sort();

  const [diffs, insiderBuys] = await Promise.all([
    getFilingDiffsForTickers(tickers, 12),
    getInsiderTradesForTickers(tickers, 8, true),
  ]);
  return NextResponse.json({
    diffs: diffs.map(({ id, ticker, filingType, filingDate, section, materiality, headline, summary }) =>
      ({ id, ticker, filingType, filingDate, section, materiality, headline, summary })),
    insiderBuys: insiderBuys.map(({ id, ticker, filingDate, insiderName, insiderTitle, totalValue }) =>
      ({ id, ticker, filingDate, insiderName, insiderTitle, totalValue })),
  }, { headers: PORTFOLIO_SIGNALS_HEADERS });
}
