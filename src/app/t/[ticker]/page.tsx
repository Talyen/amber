import type { Metadata } from "next";
import { getAllTickers, getFundamentalsIndex } from "@/data/repository";
import { buildTickerMetadata, renderTickerView } from "./_shared";

export const revalidate = 604800;
export const dynamicParams = true;

interface TickerPageProps {
  params: Promise<{ ticker: string }>;
}

// Prebuild every company, largest first, so each release starts with a warm CDN:
// ISR caches are per deployment, and a cold page is the slowest navigation Amber has.
export async function generateStaticParams() {
  if (process.env.AMBER_BROWSER_FIXTURE_BUILD === "1") {
    return [{ ticker: "AAPL" }, { ticker: "JPM" }, { ticker: "V" }];
  }
  const index = await getFundamentalsIndex();
  const tickers = index.length
    ? [...index].sort((a, b) => b.marketCap - a.marketCap).map((entry) => entry.ticker)
    : await getAllTickers();
  return tickers.map((ticker) => ({ ticker }));
}

export async function generateMetadata({
  params,
}: TickerPageProps): Promise<Metadata> {
  const { ticker } = await params;
  return buildTickerMetadata(ticker, "overview");
}

export default async function TickerPage({ params }: TickerPageProps) {
  const { ticker } = await params;
  return renderTickerView(ticker, "overview");
}
