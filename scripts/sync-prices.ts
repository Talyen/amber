/**
 * Amber Batch EOD Share Price & Market Cap Sync
 *
 * Fetches latest closing share prices in polite batches (zero API key required)
 * and updates Market Cap using reported shares outstanding when available across:
 *   - src/data/generated/companies.json
 *   - Neon Postgres (when DATABASE_URL is set)
 *
 * Usage:
 *   pnpm sync:prices
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { writeCompanyData } from "./write-company-data.ts";
import { neon } from "@neondatabase/serverless";
import { publishProductQuoteBatch } from "./valuation-research-live-source.ts";
import { isProspectiveQuoteSession, readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";
import { isFreshPriceDate, meetsQuoteCoverage, MIN_QUOTE_COVERAGE } from "../src/lib/market-price.ts";
import { normalizeSplitQuoteShares, splitAdjustedValuationShares, storedShareSplit } from "../src/data/filing-supplements.ts";
import { listedShareCount, normalizeStoredListedShares, verifiedOutstandingListedMillions, verifiedOutstandingListedShares } from "../src/data/listed-share-basis.ts";
import { fetchLiveFxRates, getUsdConversionRate, type FxRateMap } from "../src/lib/fx-rates.ts";
import type { EdgarSnapshot } from "./ingest-edgar.ts";

interface YahooChartResponse {
  chart?: {
    result?: YahooChartResult[];
  };
}

export interface YahooChartResult {
  meta?: {
    currency?: string;
    instrumentType?: string;
    exchangeTimezoneName?: string;
    currentTradingPeriod?: { regular?: { start: number; end: number } };
  };
  timestamp?: number[];
  indicators?: { quote?: Array<{ close?: Array<number | null>; volume?: Array<number | null> }> };
}

type Close = { date: string; price: number; volume?: number };

function exchangeCalendar(timeZone: string) {
  const format = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
  });
  const dates = new Map<number, string>();
  return (seconds: number) => {
    let date = dates.get(seconds);
    if (date === undefined) {
      date = format.format(seconds * 1000);
      // Most tickers share timestamps. Bound the cache for feeds with unusual session times.
      if (dates.size < 4096) dates.set(seconds, date);
    }
    return date;
  };
}

type ExchangeCalendars = Map<string, ReturnType<typeof exchangeCalendar>>;

export function completedDailyCloses(
  result: YahooChartResult,
  now: number,
  calendars: ExchangeCalendars = new Map(),
  fxRates?: FxRateMap,
): Close[] {
  const timezone = result.meta?.exchangeTimezoneName;
  const session = result.meta?.currentTradingPeriod?.regular;
  const currency = result.meta?.currency;
  if (!timezone || !currency || result.meta?.instrumentType !== "EQUITY") return [];
  if (currency !== "USD" && !fxRates) return [];
  const fxScale = currency === "USD" ? 1 : getUsdConversionRate(currency, fxRates);
  if (!Number.isFinite(fxScale) || fxScale <= 0) return [];
  let marketDate = calendars.get(timezone);
  if (!marketDate) {
    marketDate = exchangeCalendar(timezone);
    calendars.set(timezone, marketDate);
  }
  const today = marketDate(now);
  const validSession = session && Number.isFinite(session.start) && Number.isFinite(session.end) &&
    session.end > session.start ? session : null;
  const sessionDate = validSession ? marketDate(validSession.start) : null;
  // Yahoo rolls currentTradingPeriod.regular to the next trading day after post-market closes
  // (20:00 ET) while marketDate(now) is still today.
  const sessionCompleted = validSession !== null && sessionDate !== null &&
    (sessionDate > today || (sessionDate === today && now >= validSession.end));
  const quote = result.indicators?.quote?.[0];
  const closes: Close[] = [];

  for (const [index, timestamp] of (result.timestamp ?? []).entries()) {
    const rawPrice = quote?.close?.[index];
    if (typeof rawPrice !== "number" || !Number.isFinite(rawPrice) || rawPrice <= 0 ||
      !Number.isFinite(timestamp) || timestamp > now) continue;
    const date = marketDate(timestamp);
    if (date > today || (date === today && !sessionCompleted)) continue;
    const price = rawPrice * fxScale;
    const rounded = Number(price.toFixed(2));
    if (rounded > 0) {
      const volume = quote?.volume?.[index];
      closes.push(typeof volume === "number" && Number.isFinite(volume) && volume >= 0 ?
        { date, price: rounded, volume } : { date, price: rounded });
    }
  }
  return closes.sort((a, b) => a.date.localeCompare(b.date));
}

export function closeAtPeriodEnd(closes: Close[], end: string): number | undefined {
  const close = closes.findLast(({ date }) => date <= end);
  // Accommodate weekends and holidays without using stale prices or looking ahead.
  if (close && Date.parse(end) - Date.parse(close.date) <= 7 * 86_400_000) return close.price;
}

export function quoteShareBasis(company: EdgarSnapshot, date: string): { shares: number; verified: boolean } {
  const latest = company.annuals.at(-1);
  const statementEnd = latest?.periodEndDate ?? (latest?.fiscalYear === "TTM" ? company.lastFiling?.periodEnd : undefined);
  // A retained cap carries the last outstanding share count. The income
  // statement can contain a materially different diluted period average.
  const priorCapShares = company.edgarFallback && company.price > 0 && company.marketCap > 0
    ? company.marketCap / company.price : undefined;
  const reported = listedShareCount(company.ticker, company.marketCapShares ?? priorCapShares ?? latest?.dilutedShares ?? 0);
  const denominatorDate = company.marketCapShares != null ? company.marketCapSharesAsOf ?? statementEnd
    : priorCapShares != null ? company.priceAsOf : statementEnd;
  const verified = verifiedOutstandingListedMillions(
    company.ticker, company.cik, date, company.marketCapSharesAsOf ?? statementEnd,
  );
  return {
    shares: verified ?? splitAdjustedValuationShares(
      { ticker: company.ticker, cik: company.cik, priceAsOf: date }, reported,
      denominatorDate,
    ),
    verified: verified !== undefined,
  };
}

export function usePriorMarketCapForQuote(company: EdgarSnapshot, date: string): boolean {
  return Boolean(company.edgarFallback && !storedShareSplit(company) && !quoteShareBasis(company, date).verified);
}

function isUsExchange(exchange: string): boolean {
  return exchange === "NYSE" || exchange === "NASDAQ";
}

async function fetchPriceAndHistory(
  company: Pick<EdgarSnapshot, "ticker" | "exchange">,
  calendars: ExchangeCalendars,
  fxRates: FxRateMap,
  retries = 2
): Promise<Close[] | null> {
  // US share classes use a hyphen on Yahoo (BRK.B -> BRK-B), while international tickers keep their exchange suffix (MC.PA).
  const symbol = isUsExchange(company.exchange)
    ? company.ticker.replace(/\./g, "-")
    : company.ticker;
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=5y&interval=1d`;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; AmberFinance/1.0)",
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(12_000),
      });
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        await new Promise((r) => setTimeout(r, 500 * Math.pow(2, attempt)));
        continue;
      }
      if (!res.ok) return null;
      const json = (await res.json()) as YahooChartResponse;
      const result = json.chart?.result?.[0];
      if (!result) return null;
      const now = Date.now() / 1000;
      const closes = completedDailyCloses(result, now, calendars, isUsExchange(company.exchange) ? undefined : fxRates);
      const last = closes.at(-1);
      if (!last || !isFreshPriceDate(last.date, now * 1_000)) return null;
      return closes;
    } catch {
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 500 * Math.pow(2, attempt)));
      }
    }
  }
  return null;
}

function fiscalPriceHistory(company: EdgarSnapshot, closes: Close[], last: Close) {
  const history: Array<{ fiscalYear: string; price: number }> = [];
  for (const row of company.annuals) {
    const rawYear = row.fiscalYear.replace(/^FY/i, "");
    const year = rawYear.length === 2 ? `20${rawYear}` : rawYear;
    const price = row.fiscalYear === "TTM"
      ? last.price
      : closeAtPeriodEnd(closes, row.periodEndDate ?? `${year}-12-31`);
    if (price !== undefined) history.push({ fiscalYear: row.fiscalYear, price });
  }
  return history.length >= 2 ? history : undefined;
}

export interface QuoteCandidate {
  company: EdgarSnapshot;
  closes: Close[];
}

export interface SelectedQuoteSession {
  date: string;
  refreshed: Array<{ company: EdgarSnapshot; last: Close; history?: EdgarSnapshot["priceHistory"] }>;
  skippedNewerDate?: { date: string; count: number };
}

export function selectQuoteSession(
  candidates: QuoteCandidate[],
  totalCompanies: number,
  nowMs: number = Date.now(),
): SelectedQuoteSession | null {
  const uniqueDates = new Set<string>();
  for (const { closes } of candidates) {
    for (const close of closes) {
      if (isFreshPriceDate(close.date, nowMs)) uniqueDates.add(close.date);
    }
  }
  const orderedDates = [...uniqueDates].sort((a, b) => b.localeCompare(a));
  let skippedNewerDate: { date: string; count: number } | undefined;

  for (const date of orderedDates) {
    const refreshed: Array<{ company: EdgarSnapshot; last: Close; history?: EdgarSnapshot["priceHistory"] }> = [];
    for (const { company, closes } of candidates) {
      if (company.priceAsOf && date < company.priceAsOf) continue;
      if ((company.marketCapShares ?? company.annuals.at(-1)?.dilutedShares ?? 0) <= 0) continue;
      const exactClose = closes.findLast((item) => item.date === date);
      // Non-US exchanges have distinct trading calendars (e.g. Sun-Thu in Saudi Arabia, regional holidays).
      const close = exactClose ?? (!isUsExchange(company.exchange)
        ? closes.findLast((item) => item.date <= date && Date.parse(date) - Date.parse(item.date) <= 5 * 86_400_000)
        : undefined);
      if (!close) continue;
      const historyCloses = closes.filter((item) => item.date <= close.date);
      const history = company.edgarFallback ? undefined : fiscalPriceHistory(company, historyCloses, close);
      refreshed.push({ company, last: close, history });
    }
    if (meetsQuoteCoverage(refreshed.length, totalCompanies)) {
      return { date, refreshed, skippedNewerDate };
    }
    if (!skippedNewerDate) {
      skippedNewerDate = { date, count: refreshed.length };
    }
  }

  return null;
}

export async function syncPrices(options: { cwd?: string; databaseUrl?: string; delayMs?: number } = {}) {
  const outDir = path.resolve(options.cwd ?? process.cwd(), "src/data/generated");
  const companiesPath = path.join(outDir, "companies.json");

  if (!fs.existsSync(companiesPath)) {
    throw new Error("Run `pnpm ingest:edgar` first to generate companies.json.");
  }

  const snapshots = JSON.parse(
    fs.readFileSync(companiesPath, "utf8")
  ) as EdgarSnapshot[];
  for (const [index, company] of snapshots.entries()) {
    snapshots[index] = normalizeStoredListedShares(company);
  }

  console.log(
    `[amber-prices] Syncing latest EOD prices for ${snapshots.length} companies...`
  );

  const dbUrl = options.databaseUrl ?? process.env.DATABASE_URL;
  const delayMs = options.delayMs ?? 250;
  const fxRates = await fetchLiveFxRates();

  const candidates: QuoteCandidate[] = [];
  const calendars: ExchangeCalendars = new Map();
  const concurrency = 6;

  for (let i = 0; i < snapshots.length; i += concurrency) {
    const batch = snapshots.slice(i, i + concurrency);
    const results = await Promise.all(
      batch.map((c) => fetchPriceAndHistory(c, calendars, fxRates))
    );

    for (let j = 0; j < batch.length; j++) {
      const company = batch[j];
      const fetched = results[j];
      const last = fetched?.at(-1);
      if (!fetched || !last) continue;
      candidates.push({ company, closes: fetched });
    }

    // Polite throttle between batches
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
  }

  // Pick the latest fresh session date that meets coverage across the universe.
  // This prevents a handful of tickers on an incomplete upstream feed day from
  // blocking the entire nightly filing pipeline while still rejecting stale dates.
  const selected = selectQuoteSession(candidates, snapshots.length);
  if (!selected) {
    const latestDate = candidates.map(({ closes }) => closes.at(-1)?.date ?? "").filter(Boolean).sort().at(-1);
    const dateCounts = new Map<string, number>();
    for (const { closes } of candidates) {
      const date = closes.at(-1)?.date;
      if (date) dateCounts.set(date, (dateCounts.get(date) ?? 0) + 1);
    }
    const breakdown = [...dateCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([date, count]) => `${date}:${count}`)
      .join(", ");
    const latestCount = latestDate ? (dateCounts.get(latestDate) ?? 0) : 0;
    throw new Error(
      `Quote refresh reached ${latestCount}/${snapshots.length} on ${latestDate ?? "no trading date"}; ` +
      `${MIN_QUOTE_COVERAGE * 100}% required (fetched ${candidates.length}/${snapshots.length}${breakdown ? `; dates: ${breakdown}` : ""}).`
    );
  }

  if (selected.skippedNewerDate) {
    console.warn(
      `[amber-prices] Warning: ${selected.skippedNewerDate.date} only reached ` +
      `${selected.skippedNewerDate.count}/${snapshots.length}; using latest complete session ` +
      `${selected.date} (${selected.refreshed.length}/${snapshots.length}).`
    );
  }

  const latestDate = selected.date;
  const refreshed = selected.refreshed;

  for (const { company, last, history } of refreshed) {
    const { shares: latestShares, verified } = quoteShareBasis(company, last.date);
    if (verified) {
      const latest = company.annuals.at(-1);
      const statementEnd = latest?.periodEndDate ?? (latest?.fiscalYear === "TTM" ? company.lastFiling?.periodEnd : undefined);
      const evidence = verifiedOutstandingListedShares(
        company.ticker, company.cik, last.date, company.marketCapSharesAsOf ?? statementEnd,
      );
      if (evidence) {
        company.marketCapShares = evidence.millions;
        company.marketCapSharesAsOf = evidence.asOf;
      }
    }

    company.price = last.price;
    company.priceAsOf = last.date;
    company.marketCap = Math.round(last.price * latestShares);
    Object.assign(company, normalizeSplitQuoteShares(normalizeStoredListedShares(company)));
    if (!company.edgarFallback) company.priceHistory = history;
  }

  if (dbUrl && latestDate) {
    console.log(
      `[amber-prices] Updating ${refreshed.length} prices in Neon Postgres...`
    );
    let archive = false;
    if (process.argv.includes("--archive-research-closes")) {
      const metadata = new URL("../research/valuation/", import.meta.url);
      const { schedule } = JSON.parse(fs.readFileSync(new URL("prospective-registration.json", metadata), "utf8"));
      const calendar = readProspectiveCalendar(JSON.parse(fs.readFileSync(new URL(schedule.calendar, metadata), "utf8")));
      archive = isProspectiveQuoteSession(calendar, latestDate, schedule.firstFormationClose.slice(0, 10));
    }
    await publishProductQuoteBatch(neon(dbUrl), latestDate, refreshed.map(({ company: c, last }) => ({
      ticker: c.ticker, exchange: c.exchange, cik: c.cik, price: c.price, marketCap: c.marketCap,
      volume: last.volume ?? null,
      // Fallback shares may be stale. Reprice the last persisted market cap.
      usePriorMarketCap: usePriorMarketCapForQuote(c, latestDate),
      retainPriorPriceHistory: Boolean(c.edgarFallback),
      priceHistory: c.priceHistory ?? null,
    })), archive);
    try {
      const sqlClient = neon(dbUrl);
      await sqlClient`DELETE FROM search_index_snapshots`;
    } catch {
      // Disposable databases may not have the snapshot migration yet.
    }
  }

  writeCompanyData(outDir, snapshots);

  console.log(
    `[amber-prices] ✓ Updated ${latestDate} EOD prices for ${refreshed.length}/${snapshots.length} companies.`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await syncPrices();
}
