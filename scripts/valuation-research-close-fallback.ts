import { MIN_QUOTE_COVERAGE, isFreshPriceDate, meetsQuoteCoverage } from "../src/lib/market-price.ts";
import { completedDailyCloses, type YahooChartResult } from "./sync-prices.ts";
import {
  loadProductQuotes, publishResearchOnlyQuotes,
  type ProductQuote, type ProductQuoteSnapshot, type SourceCompany,
} from "./valuation-research-live-source.ts";
import type { ExchangeSession, ResearchCalendar } from "./valuation-research-time.ts";

const exchanges: Readonly<Record<string, readonly string[]>> = {
  NYSE: ["NYQ"],
  NASDAQ: ["NMS", "NGM", "NCM"],
};
const closeHour = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", hour: "numeric", hourCycle: "h23",
});
const minute = 60_000;
const captureBudget = 8 * minute;
const vendor = "Yahoo Finance regular-session daily close, captured directly for valuation research";

type QuoteSecurity = Pick<SourceCompany, "ticker" | "exchange" | "cik" | "price" | "priceAsOf" | "marketCap">;
type ResearchChart = YahooChartResult & {
  meta?: { symbol?: string; exchangeName?: string };
  events?: { splits?: Record<string, unknown> };
};

function fallbackWindow(session: ExchangeSession, calendar: ResearchCalendar, now: number) {
  const close = Date.parse(session.closeAt);
  if (now < close + 15 * minute) return false;
  const next = calendar.nextSession(session.date);
  const nextClose = Date.parse(next.closeAt);
  const nextOpen = nextClose - (Number(closeHour.format(nextClose)) * 60 - 9 * 60 - 30) * minute;
  return now < nextOpen;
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
    marketCap: target.price * shares, volume: target.volume, source: vendor,
  };
}

async function fetchClose(issuer: QuoteSecurity, session: ExchangeSession, observedAt: number) {
  if (!issuer.priceAsOf || !isFreshPriceDate(issuer.priceAsOf, Date.parse(session.closeAt))) return null;
  const symbol = issuer.ticker.replaceAll(".", "-");
  const query = new URLSearchParams({
    interval: "1d", events: "splits", period1: String(Date.parse(issuer.priceAsOf) / 1000),
    period2: String(Math.floor(observedAt / 1000)),
  });
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?${query}`;
  for (let attempt = 0; attempt <= 2; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0 (compatible; AmberFinance/1.0)", Accept: "application/json" },
        signal: AbortSignal.timeout(12_000),
      });
      if (response.ok) {
        const data = await response.json() as { chart?: { result?: ResearchChart[] } };
        const chart = data.chart?.result?.[0];
        return chart ? researchCloseFromChart(issuer, session, observedAt, chart) : null;
      }
      if (response.status !== 429 && response.status < 500) return null;
    } catch {
      // Bound retries so the next scheduled run can still fill the archive.
    }
    if (attempt < 2) await new Promise((ready) => setTimeout(ready, 500 * 2 ** attempt));
  }
  return null;
}

export async function loadScheduledResearchQuotes(
  calendar: ResearchCalendar, session: ExchangeSession,
  loadRoster: () => readonly QuoteSecurity[] | Promise<readonly QuoteSecurity[]>,
): Promise<ProductQuoteSnapshot> {
  const existing = await loadProductQuotes(session.date);
  if (existing.quotes.length) return existing;
  const startedAt = Date.now();
  if (!fallbackWindow(session, calendar, startedAt)) return existing;
  const roster = await loadRoster();
  const quotes: ProductQuote[] = [];
  const concurrency = 6;
  for (let start = 0; start < roster.length; start += concurrency) {
    const now = Date.now();
    if (!fallbackWindow(session, calendar, now)) return loadProductQuotes(session.date);
    if (now - startedAt >= captureBudget) break;
    const group = await Promise.all(roster.slice(start, start + concurrency).map((issuer) => fetchClose(issuer, session, startedAt)));
    quotes.push(...group.filter((quote) => quote !== null));
    await new Promise((ready) => setTimeout(ready, 250));
  }
  // A normally scheduled product sync can win the archive race while the
  // fallback is gathering its own quotes.
  const completed = await loadProductQuotes(session.date);
  if (completed.quotes.length || !fallbackWindow(session, calendar, Date.now())) return completed;
  if (!meetsQuoteCoverage(quotes.length, roster.length)) {
    throw new Error(`Research quote fallback verified ${quotes.length}/${roster.length} closes for ${session.date}; ${MIN_QUOTE_COVERAGE * 100}% required.`);
  }
  return publishResearchOnlyQuotes(session.date, quotes);
}
