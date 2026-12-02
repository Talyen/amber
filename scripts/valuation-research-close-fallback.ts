import { MIN_QUOTE_COVERAGE, isFreshPriceDate, meetsQuoteCoverage } from "../src/lib/market-price.ts";
import {
  loadProductQuotes, productQuoteListingCheck, publishResearchOnlyQuotes,
  type ProductQuote, type ProductQuoteSnapshot,
} from "./valuation-research-live-source.ts";
import type { ExchangeSession, ResearchCalendar } from "./valuation-research-time.ts";
import { loadPartialResearchQuotes, researchQuoteRosterDigest, savePartialResearchQuotes } from "./valuation-research-partial-quotes.ts";
import { researchCloseFromChart, researchCloseUrl, researchCloseVendor, type QuoteSecurity, type ResearchChart } from "./valuation-research-close-chart.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";

export { researchCloseFromChart } from "./valuation-research-close-chart.ts";

const closeHour = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", hour: "numeric", hourCycle: "h23",
});
const minute = 60_000;
const captureBudget = 8 * minute;
const vendor = researchCloseVendor;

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

async function fetchClose(issuer: QuoteSecurity, session: ExchangeSession, observedAt: number) {
  if (!issuer.priceAsOf || !isFreshPriceDate(issuer.priceAsOf, Date.parse(session.closeAt))) return null;
  const url = researchCloseUrl(issuer, observedAt);
  for (let attempt = 0; attempt <= 2; attempt++) {
    try {
      const requestedAt = Date.now();
      const response = await fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0 (compatible; AmberFinance/1.0)", Accept: "application/json" },
        signal: AbortSignal.timeout(12_000),
      });
      if (response.ok) {
        const reader = response.body?.getReader();
        if (!reader) return null;
        const chunks: Buffer[] = [];
        let size = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.length;
            if (size > 65536) { await reader.cancel(); return null; }
            chunks.push(Buffer.from(value));
          }
        } finally { reader.releaseLock(); }
        const bytes = Buffer.concat(chunks);
        const data = JSON.parse(bytes.toString("utf8")) as { chart?: { result?: ResearchChart[] } };
        const chart = data.chart?.result?.[0];
        const quote = chart ? researchCloseFromChart(issuer, session, observedAt, chart) : null;
        return quote ? { quote, url, cutoffAt: new Date(observedAt).toISOString(),
          requestedAt: new Date(requestedAt).toISOString(), receivedAt: new Date(Date.now()).toISOString(),
          responseSha256: sha256(bytes), responseBase64: bytes.toString("base64") } : null;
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
  const readAttempts = () => loadPartialResearchQuotes(session, rosterSha256, roster);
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
  let pending: NonNullable<Awaited<ReturnType<typeof fetchClose>>>[] = [];
  const retainPending = async () => {
    if (!pending.length) return;
    await savePartialResearchQuotes(session, rosterSha256, roster, pending);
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
    await retainPending();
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
