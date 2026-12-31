/**
 * Amber Global Non-SEC Fundamentals Ingestion Pipeline
 *
 * Fetches annual financial statements for large non-SEC international public companies
 * listed in src/data/global-companies.json via Yahoo Finance fundamentals-timeseries,
 * normalizes monetary figures to USD millions via src/lib/fx-rates.ts, and merges them
 * into src/data/generated/companies.json without overwriting SEC EDGAR issuers.
 *
 * Usage:
 *   pnpm ingest:global
 *   GLOBAL_LIMIT=30 pnpm ingest:global
 */

import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import globalCompanies from "../src/data/global-companies.json" with { type: "json" };
import {
  DEFAULT_USD_PER_UNIT,
  fetchLiveFxRates,
  getUsdConversionRate,
  type FxRateMap,
} from "../src/lib/fx-rates.ts";
import {
  type AnnualFinancials,
  type CompanySnapshot,
  computeAnnualMetrics,
  computeNetDilutionCagr,
  defaultDcfFromMetrics,
  isFinancialInstitution,
} from "../src/lib/finance.ts";
import { writeCompanyData } from "./write-company-data.ts";
import { ordinaryPerListedShare } from "../src/data/listed-share-basis.ts";
import type { EdgarSnapshot } from "./ingest-edgar.ts";

export interface GlobalRosterEntry {
  ticker: string;
  name: string;
  exchange: string;
  country: string;
  sector: string;
}

interface YahooTimeseriesPoint {
  asOfDate?: string;
  periodType?: string;
  currencyCode?: string;
  reportedValue?: { raw?: number; fmt?: string };
}

interface YahooTimeseriesEntry {
  meta?: { type?: string[]; symbol?: string[] };
  [key: string]: unknown;
}

export interface YahooTimeseriesResponse {
  timeseries?: {
    result?: YahooTimeseriesEntry[];
    error?: unknown;
  };
}

const YAHOO_ANNUAL_TYPES = [
  "annualTotalRevenue",
  "annualOperatingRevenue",
  "annualGrossProfit",
  "annualOperatingIncome",
  "annualNetIncome",
  "annualNetIncomeCommonStockholders",
  "annualOperatingCashFlow",
  "annualCapitalExpenditure",
  "annualStockBasedCompensation",
  "annualRepurchaseOfCapitalStock",
  "annualCashDividendsPaid",
  "annualDilutedAverageShares",
  "annualBasicAverageShares",
  "annualOrdinarySharesNumber",
  "annualShareIssued",
  "annualStockholdersEquity",
  "annualCommonStockEquity",
  "annualCashAndCashEquivalents",
  "annualCashCashEquivalentsAndShortTermInvestments",
  "annualTotalDebt",
  "annualDepreciationAndAmortization",
  "annualGoodwill",
  "annualOtherIntangibleAssets",
  "annualGoodwillAndOtherIntangibleAssets",
  "annualResearchAndDevelopment",
  "annualSellingGeneralAndAdministration",
] as const;

const CONCURRENCY = 4;
const REQUEST_SPACING_MS = 160;
let requestQueue = Promise.resolve();
let nextRequestAt = 0;

function fetchPolite(url: string): Promise<Response> {
  const dispatch = requestQueue.then(async () => {
    const delay = Math.ceil(nextRequestAt - performance.now());
    if (delay > 0) await sleep(delay);
    nextRequestAt = performance.now() + REQUEST_SPACING_MS;
    return {
      response: fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; AmberFinance/1.0)",
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(15_000),
      }),
    };
  });
  requestQueue = dispatch.then(() => undefined, () => undefined);
  return dispatch.then(({ response }) => response);
}

async function fetchYahooTimeseries(symbol: string, retries = 2): Promise<YahooTimeseriesResponse | null> {
  const period1 = Math.floor(Date.UTC(2019, 0, 1) / 1000);
  const period2 = Math.floor(Date.now() / 1000) + 86_400;
  const url =
    `https://query1.finance.yahoo.com/ws/fundamentals-timeseries/v1/finance/timeseries/${encodeURIComponent(symbol)}` +
    `?type=${YAHOO_ANNUAL_TYPES.join(",")}&period1=${period1}&period2=${period2}`;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchPolite(url);
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        await sleep(600 * Math.pow(2, attempt));
        continue;
      }
      if (!res.ok) return null;
      return (await res.json()) as YahooTimeseriesResponse;
    } catch {
      if (attempt < retries) await sleep(600 * Math.pow(2, attempt));
    }
  }
  return null;
}

type SeriesPoint = { value: number; currency: string };
type SeriesMap = Map<string, Map<string, SeriesPoint>>;

export function parseYahooTimeseries(response: YahooTimeseriesResponse): SeriesMap {
  const byType: SeriesMap = new Map();
  for (const entry of response.timeseries?.result ?? []) {
    const type = entry.meta?.type?.[0];
    if (!type) continue;
    const rawPoints = entry[type];
    if (!Array.isArray(rawPoints)) continue;
    const byDate = byType.get(type) ?? new Map<string, SeriesPoint>();
    for (const point of rawPoints as YahooTimeseriesPoint[]) {
      const date = point?.asOfDate;
      const val = point?.reportedValue?.raw;
      if (typeof date !== "string" || typeof val !== "number" || !Number.isFinite(val)) continue;
      byDate.set(date, {
        value: val,
        currency: typeof point.currencyCode === "string" && point.currencyCode ? point.currencyCode : "USD",
      });
    }
    byType.set(type, byDate);
  }
  return byType;
}

function pickValue(
  series: SeriesMap,
  types: readonly string[],
  date: string,
): SeriesPoint | undefined {
  for (const type of types) {
    const point = series.get(type)?.get(date);
    if (point !== undefined) return point;
  }
  return undefined;
}

function toUsdMillions(point: SeriesPoint | undefined, fxRates: FxRateMap): number | null {
  if (!point) return null;
  const fx = getUsdConversionRate(point.currency, fxRates);
  return Math.round((point.value * fx) / 1e6);
}

/**
 * Reviewed forward splits after which Yahoo still reports earlier period-end share counts unadjusted.
 * Yahoo usually restates them later, so only counts under unadjustedBelowMillions are multiplied.
 */
const GLOBAL_SPLITS: Record<string, { effective: string; newPerOld: number; unadjustedBelowMillions: number; source: string }> = {
  "6861.T": {
    effective: "2026-11-19",
    newPerOld: 5,
    unadjustedBelowMillions: 500,
    source: "https://query1.finance.yahoo.com/v8/finance/chart/6861.T?range=2y&interval=1d&events=splits",
  },
  BN: {
    effective: "2025-10-10",
    newPerOld: 1.5,
    unadjustedBelowMillions: 1900,
    source: "https://query1.finance.yahoo.com/v8/finance/chart/BN?range=2y&interval=1d&events=splits",
  },
};

function toListedSharesMillions(point: SeriesPoint | undefined, ticker: string, periodEnd: string): number {
  if (!point || point.value <= 0) return 0;
  const reported = point.value / 1e6;
  const split = GLOBAL_SPLITS[ticker];
  const splitFactor = split && periodEnd < split.effective && reported < split.unadjustedBelowMillions ? split.newPerOld : 1;
  // Yahoo counts ordinary shares even for a U.S. depositary listing.
  const millions = reported * splitFactor / (ordinaryPerListedShare(ticker) ?? 1);
  return Number(millions.toFixed(millions < 10 ? 3 : millions < 100 ? 2 : 1));
}

function buildGlobalTagline(
  entry: GlobalRosterEntry,
  trueFcfMargin: number | null,
  dilutionCagr: number | null,
  hasSbc: boolean,
): string {
  const shareNote = dilutionCagr === null
    ? ""
    : ` with a ${dilutionCagr >= 0 ? "+" : ""}${dilutionCagr.toFixed(1)}%/yr share count trend`;
  if (trueFcfMargin === null) {
    return `${entry.country} financial issuer normalized to USD${shareNote}`;
  }
  const fcfLabel = hasSbc ? "FCF margin" : "reported FCF margin";
  return `${entry.country} issuer normalized to USD (${trueFcfMargin.toFixed(1)}% ${fcfLabel}${shareNote})`;
}

export function buildGlobalSnapshot(
  entry: GlobalRosterEntry,
  response: YahooTimeseriesResponse,
  fxRates: FxRateMap = DEFAULT_USD_PER_UNIT,
  existing?: EdgarSnapshot,
): EdgarSnapshot | null {
  const series = parseYahooTimeseries(response);
  const revDates = new Set<string>();
  for (const type of ["annualTotalRevenue", "annualOperatingRevenue"]) {
    for (const [date, point] of series.get(type) ?? []) {
      if (point.value > 0) revDates.add(date);
    }
  }
  const sortedDates = [...revDates].sort().slice(-5);
  if (sortedDates.length < 2) return existing ?? null;

  const latestDate = sortedDates[sortedDates.length - 1];
  if (latestDate < "2023-01-01") return existing ?? null;

  const financialIssuer = isFinancialInstitution({ sector: entry.sector });
  let anySbcReported = false;

  const annuals: AnnualFinancials[] = [];
  for (const date of sortedDates) {
    const rev = toUsdMillions(pickValue(series, ["annualTotalRevenue", "annualOperatingRevenue"], date), fxRates);
    if (rev === null || rev <= 0) continue;

    const ocf = toUsdMillions(pickValue(series, ["annualOperatingCashFlow"], date), fxRates);
    const capexRaw = toUsdMillions(pickValue(series, ["annualCapitalExpenditure"], date), fxRates);
    const sbcRaw = toUsdMillions(pickValue(series, ["annualStockBasedCompensation"], date), fxRates);
    if (sbcRaw !== null && Math.abs(sbcRaw) > 0) anySbcReported = true;
    const buybacksRaw = toUsdMillions(pickValue(series, ["annualRepurchaseOfCapitalStock"], date), fxRates);
    const dividendsRaw = toUsdMillions(pickValue(series, ["annualCashDividendsPaid"], date), fxRates);
    const shares = toListedSharesMillions(
      pickValue(series, [
        "annualDilutedAverageShares",
        "annualBasicAverageShares",
        "annualOrdinarySharesNumber",
        "annualShareIssued",
      ], date),
      entry.ticker,
      date,
    );
    const netIncome = toUsdMillions(
      pickValue(series, ["annualNetIncome", "annualNetIncomeCommonStockholders"], date),
      fxRates,
    );
    const equity = toUsdMillions(
      pickValue(series, ["annualStockholdersEquity", "annualCommonStockEquity"], date),
      fxRates,
    );
    if (!financialIssuer && ocf === null) continue;
    if (financialIssuer && equity === null && netIncome === null) continue;

    const gp = toUsdMillions(pickValue(series, ["annualGrossProfit"], date), fxRates);
    const opInc = toUsdMillions(pickValue(series, ["annualOperatingIncome"], date), fxRates);
    const rd = toUsdMillions(pickValue(series, ["annualResearchAndDevelopment"], date), fxRates);
    const sga = toUsdMillions(pickValue(series, ["annualSellingGeneralAndAdministration"], date), fxRates);
    const da = toUsdMillions(pickValue(series, ["annualDepreciationAndAmortization"], date), fxRates);
    const gw = toUsdMillions(pickValue(series, ["annualGoodwill"], date), fxRates);
    const intang = toUsdMillions(pickValue(series, ["annualOtherIntangibleAssets"], date), fxRates);
    const combinedGw = toUsdMillions(pickValue(series, ["annualGoodwillAndOtherIntangibleAssets"], date), fxRates);
    const goodwillIntangibles =
      gw !== null || intang !== null
        ? Math.max(0, gw ?? 0) + Math.max(0, intang ?? 0)
        : combinedGw !== null
          ? Math.max(0, combinedGw)
          : null;
    const cash = toUsdMillions(
      pickValue(series, ["annualCashCashEquivalentsAndShortTermInvestments", "annualCashAndCashEquivalents"], date),
      fxRates,
    );
    const debt = toUsdMillions(pickValue(series, ["annualTotalDebt"], date), fxRates);

    annuals.push({
      fiscalYear: `FY${date.slice(2, 4)}`,
      periodEndDate: date,
      revenue: rev,
      operatingCashFlow: ocf ?? 0,
      capex: capexRaw !== null ? Math.abs(capexRaw) : 0,
      sbc: sbcRaw !== null ? Math.abs(sbcRaw) : 0,
      buybacks: buybacksRaw !== null ? Math.abs(buybacksRaw) : 0,
      dilutedShares: shares,
      grossProfit: gp,
      rdExpense: rd !== null ? Math.abs(rd) : null,
      sgaExpense: sga !== null ? Math.abs(sga) : null,
      operatingIncome: opInc,
      netIncome,
      stockholdersEquity: equity,
      depreciationAmortization: da !== null ? Math.abs(da) : null,
      goodwillIntangibles,
      preferredEquity: null,
      preferredDividends: null,
      dividendsPaid: dividendsRaw !== null ? Math.abs(dividendsRaw) : null,
      cashAndEquiv: cash,
      totalDebt: debt,
    });
  }

  if (annuals.length < 2) return existing ?? null;
  const latestRow = annuals[annuals.length - 1];
  const latestOrdinaryShares = toListedSharesMillions(
    pickValue(series, ["annualOrdinarySharesNumber", "annualShareIssued"], latestRow.periodEndDate ?? latestDate),
    entry.ticker,
    latestRow.periodEndDate ?? latestDate,
  );
  if (latestRow.dilutedShares <= 0 && latestOrdinaryShares > 0) {
    latestRow.dilutedShares = latestOrdinaryShares;
  }
  if (latestRow.dilutedShares <= 0) return existing ?? null;

  const computed = computeAnnualMetrics(annuals);
  const latestComputed = computed[computed.length - 1];
  const dilutionCagr = computeNetDilutionCagr(annuals);
  const marketCapShares = latestOrdinaryShares > 0 ? latestOrdinaryShares : latestComputed.dilutedShares;
  const price = existing?.price ?? 0;
  const marketCap = price > 0 ? Math.round(price * marketCapShares) : 0;

  return {
    ticker: entry.ticker,
    cik: "",
    name: entry.name,
    exchange: entry.exchange,
    sector: entry.sector,
    tagline: buildGlobalTagline(
      entry,
      financialIssuer ? null : latestComputed.trueFcfMargin,
      dilutionCagr,
      anySbcReported,
    ),
    price,
    priceAsOf: existing?.priceAsOf ?? null,
    marketCap,
    marketCapShares,
    marketCapSharesAsOf: latestRow.periodEndDate ?? latestDate,
    cashAndEquiv: latestRow.cashAndEquiv ?? 0,
    totalDebt: latestRow.totalDebt ?? 0,
    lastFiling: {
      type: "Annual",
      date: latestRow.periodEndDate ?? latestDate,
      periodEnd: latestRow.periodEndDate ?? latestDate,
      accessionNumber: "",
    },
    annuals,
    priceHistory: existing?.priceHistory,
    defaultDcf: defaultDcfFromMetrics(computed),
    filingDiffs: [],
  };
}

async function run() {
  const outDir = path.resolve(process.cwd(), "src/data/generated");
  const companiesPath = path.join(outDir, "companies.json");
  const existingList: EdgarSnapshot[] = fs.existsSync(companiesPath)
    ? (JSON.parse(fs.readFileSync(companiesPath, "utf8")) as EdgarSnapshot[])
    : [];
  const existingMap = new Map(existingList.map((c) => [c.ticker, c]));

  const limit = Number(process.env.GLOBAL_LIMIT ?? String(globalCompanies.length));
  const roster = (globalCompanies as GlobalRosterEntry[])
    .slice(0, Number.isSafeInteger(limit) && limit > 0 ? limit : globalCompanies.length)
    .filter((entry) => {
      const existing = existingMap.get(entry.ticker);
      // Never overwrite an SEC EDGAR issuer with non-SEC data.
      return !existing || !/^\d{10}$/.test(existing.cik);
    });

  console.log(`[amber-global] Fetching FX rates and global financials for ${roster.length} non-SEC issuers...`);
  const fxRates = await fetchLiveFxRates();

  let next = 0;
  let completed = 0;
  let ingested = 0;
  const results: Array<EdgarSnapshot | null> = new Array(roster.length);

  async function worker() {
    while (next < roster.length) {
      const idx = next++;
      const entry = roster[idx];
      const existing = existingMap.get(entry.ticker);
      const response = await fetchYahooTimeseries(entry.ticker);
      const snapshot = response ? buildGlobalSnapshot(entry, response, fxRates, existing) : (existing ?? null);
      results[idx] = snapshot;
      if (snapshot) ingested++;
      completed++;
      if (completed % 25 === 0 || completed === roster.length) {
        console.log(`[amber-global] Progress: ${completed}/${roster.length} checked | ${ingested} snapshots`);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, roster.length) }, worker));

  const merged = new Map<string, CompanySnapshot>(existingMap);
  const globalTickers: string[] = [];
  for (const snapshot of results) {
    if (!snapshot) continue;
    merged.set(snapshot.ticker, snapshot);
    globalTickers.push(snapshot.ticker);
  }

  writeCompanyData(outDir, [...merged.values()]);

  const universePath = process.env.AMBER_INGEST_UNIVERSE_PATH;
  if (universePath && fs.existsSync(universePath)) {
    const existingUniverse = JSON.parse(fs.readFileSync(universePath, "utf8")) as string[];
    const combined = [...new Set([...existingUniverse, ...globalTickers])];
    fs.writeFileSync(universePath, JSON.stringify(combined) + "\n");
  }

  console.log(`[amber-global] Merged ${ingested} global issuers. Total companies: ${merged.size}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run();
}
