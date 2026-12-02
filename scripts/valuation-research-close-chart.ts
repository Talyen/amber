import { isFreshPriceDate } from "../src/lib/market-price.ts";
import { completedDailyCloses, type YahooChartResult } from "./sync-prices.ts";
import type { ProductQuote, SourceCompany } from "./valuation-research-live-source.ts";
import type { ExchangeSession } from "./valuation-research-time.ts";

export type QuoteSecurity = Pick<SourceCompany, "ticker" | "exchange" | "cik" | "price" | "priceAsOf" | "marketCap">;
export type ResearchChart = YahooChartResult & {
  meta?: { symbol?: string; exchangeName?: string };
  events?: { splits?: Record<string, unknown> };
};
export const researchCloseVendor = "Yahoo Finance regular-session daily close, captured directly for valuation research";
const exchanges: Readonly<Record<string, readonly string[]>> = {
  NYSE: ["NYQ"],
  NASDAQ: ["NMS", "NGM", "NCM"],
};

export function researchCloseUrl(issuer: QuoteSecurity, cutoff: number) {
  if (!issuer.priceAsOf) throw new Error("The frozen issuer has no prior quote date.");
  const symbol = issuer.ticker.replaceAll(".", "-");
  const query = new URLSearchParams({
    interval: "1d", events: "splits", period1: String(Date.parse(issuer.priceAsOf) / 1000),
    period2: String(Math.floor(cutoff / 1000)),
  });
  return `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?${query}`;
}

export function researchCloseFromChart(
  issuer: QuoteSecurity, session: ExchangeSession, observedAt: number, chart: ResearchChart,
): ProductQuote | null {
  const symbol = issuer.ticker.replaceAll(".", "-");
  const exchange = exchanges[issuer.exchange.trim().toUpperCase()];
  if (observedAt < Date.parse(session.closeAt) || chart.meta?.symbol !== symbol ||
      chart.meta.exchangeTimezoneName !== "America/New_York" || !exchange?.includes(chart.meta.exchangeName ?? "") ||
      Object.keys(chart.events?.splits ?? {}).length ||
      !isFreshPriceDate(issuer.priceAsOf, Date.parse(session.closeAt))) return null;
  const [target, duplicate] = completedDailyCloses(chart, observedAt / 1000).filter(({ date }) => date === session.date);
  const shares = issuer.marketCap / issuer.price;
  if (!target?.volume || duplicate || !Number.isFinite(shares) || shares <= 0) return null;
  return {
    ticker: issuer.ticker, exchange: issuer.exchange, cik: issuer.cik, price: target.price, priceAsOf: session.date,
    marketCap: target.price * shares, volume: target.volume, source: researchCloseVendor,
  };
}
