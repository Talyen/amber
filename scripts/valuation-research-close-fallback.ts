import { MIN_QUOTE_COVERAGE, isFreshPriceDate, meetsQuoteCoverage } from "../src/lib/market-price.ts";
import { completedDailyCloses, type YahooChartResult } from "./sync-prices.ts";
import {
  loadProductQuotes, productQuoteListingCheck, publishResearchOnlyQuotes,
  type ProductQuote, type ProductQuoteSnapshot, type SourceCompany,
} from "./valuation-research-live-source.ts";
import type { ExchangeSession, ResearchCalendar } from "./valuation-research-time.ts";
import { loadPartialResearchQuotes, researchQuoteRosterDigest, savePartialResearchQuotes } from "./valuation-research-partial-quotes.ts";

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

export function matchingResearchQuotes(
  snapshot: ProductQuoteSnapshot, roster: readonly QuoteSecurity[], session: ExchangeSession,
) {
  const companies = new Map(roster.map((company) => [company.ticker, company]));
  if (!roster.length || companies.size !== roster.length) throw new Error("The research quote roster must contain unique securities.");
  const confirmListing = productQuoteListingCheck(snapshot);
  const matched = new Map<string, ProductQuote>();
  for (const quote of snapshot.quotes) {
    const company = companies.get(quote.ticker);
    if (!company || !/^\d{1,10}$/.test(quote.cik) || !/^\d{1,10}$/.test(company.cik) ||
        Number(quote.cik) === 0 || Number(quote.cik) !== Number(company.cik) ||
        quote.exchange !== company.exchange || quote.priceAsOf !== session.date ||
        !Number.isFinite(quote.price) || quote.price <= 0 ||
        !Number.isFinite(quote.volume) || quote.volume! <= 0 || !confirmListing(quote)) continue;
    const originalShares = company.marketCap / company.price;
    const quotedShares = quote.marketCap / quote.price;
    if (!Number.isFinite(originalShares) || originalShares <= 0 || !Number.isFinite(quotedShares) ||
        quotedShares / originalShares < 2 / 3 || quotedShares / originalShares > 1.5) continue;
    if (matched.has(quote.ticker)) throw new Error("The research quote snapshot repeats a security.");
    matched.set(quote.ticker, quote);
  }
  return matched;
}

export function requireResearchQuoteCoverage(
  snapshot: ProductQuoteSnapshot, roster: readonly QuoteSecurity[], session: ExchangeSession,
) {
  const quotes = matchingResearchQuotes(snapshot, roster, session);
  if (!meetsQuoteCoverage(quotes.size, roster.length)) {
    throw new Error(`Research quote fallback verified ${quotes.size}/${roster.length} closes for ${session.date}; ${MIN_QUOTE_COVERAGE * 100}% required.`);
  }
  return quotes;
}

export function mergeResearchQuoteAttempts(
  snapshots: readonly ProductQuoteSnapshot[], roster: readonly QuoteSecurity[], session: ExchangeSession,
) {
  const accepted = new Map<string, ProductQuote>();
  const conflicts = new Set<string>();
  for (const snapshot of snapshots) {
    for (const [ticker, quote] of matchingResearchQuotes(snapshot, roster, session)) {
      const prior = accepted.get(ticker);
      if (prior && (prior.price !== quote.price || prior.exchange !== quote.exchange || Number(prior.cik) !== Number(quote.cik))) {
        accepted.delete(ticker);
        conflicts.add(ticker);
      } else if (!prior && !conflicts.has(ticker)) {
        accepted.set(ticker, quote);
      }
    }
  }
  return { accepted, conflicts };
}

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
  operations: { loadQuotes?: typeof loadProductQuotes; fetchClose?: typeof fetchClose;
    publishQuotes?: typeof publishResearchOnlyQuotes } = {},
): Promise<ProductQuoteSnapshot> {
  const loadQuotes = operations.loadQuotes ?? loadProductQuotes;
  const existing = await loadQuotes(session.date);
  const roster = await loadRoster();
  const rosterSha256 = researchQuoteRosterDigest(roster);
  const readAttempts = () => loadPartialResearchQuotes(session, rosterSha256);
  const attempts = await readAttempts();
  const initial = mergeResearchQuoteAttempts([existing, ...attempts.map((attempt) => ({
    provenance: vendor, observedAt: attempt.observedAt, quotes: attempt.quotes,
  }))], roster, session);
  const snapshot = (quotes: ProductQuote[], receipts: Awaited<ReturnType<typeof readAttempts>>): ProductQuoteSnapshot => ({
    provenance: "Completed product and direct research closing quotes",
    observedAt: new Date(Date.now()).toISOString(), quotes,
    ...(receipts.length ? { partialResearchQuotes: { rosterSha256,
      attempts: receipts.map(({ payloadSha256, observedAt }) => ({ sha256: payloadSha256, observedAt })) } } : {}),
  });
  if (meetsQuoteCoverage(initial.accepted.size, roster.length)) return snapshot([...initial.accepted.values()], attempts);
  const startedAt = Date.now();
  if (!fallbackWindow(session, calendar, startedAt)) {
    requireResearchQuoteCoverage(snapshot([...initial.accepted.values()], attempts), roster, session);
  }
  const missing = roster.filter(({ ticker }) => !initial.accepted.has(ticker) && !initial.conflicts.has(ticker));
  let pending: ProductQuote[] = [];
  const retainPending = async () => {
    if (!pending.length) return;
    await savePartialResearchQuotes(session, rosterSha256, pending);
    pending = [];
  };
  const concurrency = 6;
  for (let start = 0; start < missing.length; start += concurrency) {
    const now = Date.now();
    if (!fallbackWindow(session, calendar, now)) break;
    if (now - startedAt >= captureBudget) break;
    const group = await Promise.all(missing.slice(start, start + concurrency).map((issuer) =>
      (operations.fetchClose ?? fetchClose)(issuer, session, startedAt)));
    pending.push(...group.filter((quote) => quote !== null));
    if (pending.length >= 30) await retainPending();
    await new Promise((ready) => setTimeout(ready, 250));
  }
  await retainPending();
  // A normally scheduled product sync can win the archive race while the
  // fallback is gathering its own quotes.
  const completed = await loadQuotes(session.date);
  const retained = await readAttempts();
  const merged = mergeResearchQuoteAttempts([completed, ...retained.map((attempt) => ({
    provenance: vendor, observedAt: attempt.observedAt, quotes: attempt.quotes,
  }))], roster, session);
  const combined = snapshot([...merged.accepted.values()], retained);
  requireResearchQuoteCoverage(combined, roster, session);
  if (completed.quotes.length) return combined;
  const published = await (operations.publishQuotes ?? publishResearchOnlyQuotes)(session.date, combined.quotes);
  const final = mergeResearchQuoteAttempts([published, combined], roster, session);
  const verified = snapshot([...final.accepted.values()], retained);
  requireResearchQuoteCoverage(verified, roster, session);
  return verified;
}
