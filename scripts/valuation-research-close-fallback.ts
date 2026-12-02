import { MIN_QUOTE_COVERAGE, isFreshPriceDate, meetsQuoteCoverage } from "../src/lib/market-price.ts";
import {
  corroborateProductQuoteListings, loadProductQuotes, productQuoteListingCheck, publishResearchOnlyQuotes,
  type ProductQuote, type ProductQuoteSnapshot,
} from "./valuation-research-live-source.ts";
import type { ExchangeSession, ResearchCalendar } from "./valuation-research-time.ts";
import { loadPartialResearchQuotes, researchQuoteRosterDigest, savePartialResearchQuotes } from "./valuation-research-partial-quotes.ts";
import { researchCloseFromChart, researchCloseUrl, researchCloseVendor, type QuoteSecurity, type ResearchChart } from "./valuation-research-close-chart.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";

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

/**
 * Revisit only selected unresolved entry positions using the original roster.
 * Completed batches remain usable after the direct-source request window closes.
 */
export async function collectTargetedResearchQuotes(
  calendar: ResearchCalendar, session: ExchangeSession, roster: readonly QuoteSecurity[], targetTickers: readonly string[],
  operations: { loadQuotes?: typeof loadProductQuotes; fetchClose?: typeof fetchClose;
    loadAttempts?: typeof loadPartialResearchQuotes; saveAttempt?: typeof savePartialResearchQuotes;
    corroborate?: typeof corroborateProductQuoteListings } = {},
) {
  const targets = new Set(targetTickers);
  if (!targets.size || targets.size !== targetTickers.length) throw new Error("Entry retry targets must be nonempty and unique.");
  const rosterTickers = new Set(roster.map(({ ticker }) => ticker));
  if (rosterTickers.size !== roster.length || targetTickers.some((ticker) => !rosterTickers.has(ticker))) {
    throw new Error("Entry retry targets must belong to the unique frozen roster.");
  }
  const rosterSha256 = researchQuoteRosterDigest(roster);
  const loadQuotes = operations.loadQuotes ?? loadProductQuotes;
  const loadAttempts = operations.loadAttempts ?? loadPartialResearchQuotes;
  const readAttempts = () => loadAttempts(session, rosterSha256, roster);
  const verifyCompletedClock = (batch: ProductQuoteSnapshot) => {
    if (batch.quotes.length) {
      const observedAt = Date.parse(batch.observedAt);
      if (!Number.isFinite(observedAt) || observedAt < Date.parse(session.closeAt) || observedAt > Date.now()) {
        throw new Error("A completed entry quote batch is outside its observation clock.");
      }
    }
    return batch;
  };
  const asSnapshots = (attempts: Awaited<ReturnType<typeof readAttempts>>) => attempts.map((attempt) => ({
    provenance: vendor, observedAt: attempt.observedAt, quotes: attempt.quotes,
  }));
  const existing = verifyCompletedClock(await loadQuotes(session.date));
  let attempts = await readAttempts();
  const initial = mergeResearchQuoteAttempts([existing, ...asSnapshots(attempts)], roster, session);
  const missing = roster.filter(({ ticker }) => targets.has(ticker) && !initial.accepted.has(ticker) && !initial.conflicts.has(ticker));
  const startedAt = Date.now();
  if (missing.length && fallbackWindow(session, calendar, startedAt)) {
    for (let start = 0; start < missing.length; start += 6) {
      const now = Date.now();
      if (!fallbackWindow(session, calendar, now) || now - startedAt >= captureBudget) break;
      const group = await Promise.all(missing.slice(start, start + 6).map((issuer) =>
        (operations.fetchClose ?? fetchClose)(issuer, session, startedAt)));
      const evidence = group.filter((item) => item !== null);
      if (evidence.length) await (operations.saveAttempt ?? savePartialResearchQuotes)(session, rosterSha256, roster, evidence);
      await new Promise((ready) => setTimeout(ready, 250));
    }
    attempts = await readAttempts();
  }
  const latest = verifyCompletedClock(await loadQuotes(session.date));
  const merged = mergeResearchQuoteAttempts([existing, latest, ...asSnapshots(attempts)], roster, session);
  const quotes = [...merged.accepted.values()].filter(({ ticker }) => targets.has(ticker));
  if (!quotes.length) return { status: "no-targeted-entry-quotes" as const, conflicts: [...merged.conflicts].filter((ticker) => targets.has(ticker)) };
  const relevant = attempts.filter((attempt) => attempt.quotes.some(({ ticker }) => quotes.some((quote) => quote.ticker === ticker)));
  const objects = new Map<string, Buffer>();
  for (const { schemaVersion, session: date, rosterSha256: digest, observedAt, evidence, payloadSha256 } of relevant) {
    const bytes = Buffer.from(encode({ schemaVersion, session: date, rosterSha256: digest, observedAt, evidence }));
    if (sha256(bytes) !== payloadSha256) throw new Error("Partial entry quote evidence changed after replay.");
    objects.set(payloadSha256, bytes);
  }
  const snapshot: ProductQuoteSnapshot = {
    provenance: "Verified selected-position retry for the original scheduled close",
    observedAt: new Date(Date.now()).toISOString(), quotes,
    ...(relevant.length ? { partialResearchQuotes: { rosterSha256,
      attempts: relevant.map(({ payloadSha256, observedAt }) => ({ sha256: payloadSha256, observedAt })) } } : {}),
  };
  const corroborated = await (operations.corroborate ?? corroborateProductQuoteListings)(snapshot);
  if (!corroborated.listingDirectory) throw new Error("A targeted entry retry requires SEC listing evidence.");
  const matched = matchingResearchQuotes(corroborated, roster, session);
  if (!matched.size) return { status: "no-targeted-entry-quotes" as const, conflicts: [...merged.conflicts].filter((ticker) => targets.has(ticker)) };
  return { status: "targeted-entry-quotes" as const, snapshot: { ...corroborated, quotes: [...matched.values()] }, objects,
    conflicts: [...merged.conflicts].filter((ticker) => targets.has(ticker)) };
}
