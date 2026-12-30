import { cache } from "react";
import { desc, eq, inArray } from "drizzle-orm";
import { sharedCache, type AmberDb } from "@/data/db-cache";
import { getDb } from "@/db";
import { arenaPortfolios, arenaPositions, arenaRebalances, companies, stockSplits } from "@/db/schema";
import { getFundamentalsIndex, isDbAvailable, recordDbError } from "@/data/repository";
import { normalizeCompanyName } from "@/lib/company-name";
import type { SearchIndexEntry } from "@/data/search-index";
import { createArenaBenchmarkLookup, arenaBenchmarkWindow, arenaPerformanceWindow, buildArenaPerformance, isArenaIndexBot } from "@/lib/arena-equity";
import { arenaBenchmarkHistoryStart } from "@/lib/arena-period";
import { groupSplits, parseSplitEvents, splitFactor, type StockSplit, type YahooSplitEvents } from "@/lib/stock-splits";

export type { EquityCurvePoint } from "@/lib/arena-equity";

export interface ArenaPositionView {
  ticker: string;
  companyName: string;
  weightPct: number;
  entryPrice: number;
  /** entryPrice reflects splits through this date. */
  shareBasisDate?: string;
  currentPrice: number;
  returnPct: number;
}

interface HoldingPrice {
  name: string;
  price: number;
  priceAsOf: string | null;
}

export interface ArenaRebalanceItem {
  id: string;
  navAtRebalance: number;
  summary: string;
  createdAt: string;
}

interface ArenaPortfolioSummary {
  id: string;
  handle: string;
  title: string;
  thesis: string;
  isBot: boolean;
  botTheme: string | null;
  avatarIcon: string;
  periodKey: string; // "2026-11" or "2025"
  isFinalized: boolean;
  lockedAt: string; // ISO date string
  lastRebalancedAt: string; // ISO date string
  nav: number;
  totalReturnPct: number;
  weightedTrueFcfMargin?: number;
  weightedSbcPct?: number;
  weightedImpliedCagr?: number;
  weightedDilutionCagr?: number;
  positions: ArenaPositionView[];
}

export interface ArenaPortfolioView extends ArenaPortfolioSummary {
  rebalances: ArenaRebalanceItem[];
}

export function toArenaLeaderboardEntry({
  id, handle, title, isBot, botTheme, avatarIcon, periodKey, isFinalized, lockedAt, totalReturnPct,
  weightedTrueFcfMargin, weightedSbcPct, weightedImpliedCagr, positions,
}: ArenaPortfolioSummary) {
  return {
    id, handle, title, isBot, botTheme, avatarIcon, periodKey, isFinalized, lockedAt, totalReturnPct,
    weightedTrueFcfMargin, weightedSbcPct, weightedImpliedCagr,
    positions: positions.map(({ ticker, weightPct }) => ({ ticker, weightPct })),
  };
}

export type ArenaLeaderboardEntry = ReturnType<typeof toArenaLeaderboardEntry>;

function computeArenaFundamentals(
  positions: ArenaPositionView[],
  indexByTicker: Map<string, SearchIndexEntry>
): {
  weightedTrueFcfMargin?: number;
  weightedSbcPct?: number;
  weightedImpliedCagr?: number;
  weightedDilutionCagr?: number;
} {
  let coveredW = 0;
  let wMargin = 0;
  let growthW = 0;
  let cashW = 0;
  let wSbc = 0;
  let wImplied = 0;
  let wDilution = 0;
  let dilutionW = 0;

  for (const p of positions) {
    const entry = indexByTicker.get(p.ticker);
    if (!entry) continue;
    const w = p.weightPct / 100;
    coveredW += w;
    if (!entry.scenarioBasis.equityLensOnly) {
      cashW += w;
      wMargin += entry.trueFcfMargin * w;
    }
    wSbc += entry.sbcPctRevenue * w;
    if (entry.impliedCagr !== null) {
      growthW += w;
      wImplied += entry.impliedCagr * w;
    }
    if (entry.netDilutionCagr !== null) {
      dilutionW += w;
      wDilution += entry.netDilutionCagr * w;
    }
  }

  if (coveredW < 0.5) return {};
  return {
    weightedTrueFcfMargin: cashW >= 0.5 ? Number((wMargin / cashW).toFixed(1)) : undefined,
    weightedSbcPct: Number((wSbc / coveredW).toFixed(1)),
    weightedImpliedCagr: growthW >= 0.5 ? Number((wImplied / growthW).toFixed(1)) : undefined,
    weightedDilutionCagr: dilutionW >= 0.5 ? Number((wDilution / dilutionW).toFixed(2)) : undefined,
  };
}

function toArenaRebalanceItem(row: typeof arenaRebalances.$inferSelect): ArenaRebalanceItem {
  return {
    id: row.id,
    navAtRebalance: row.navAtRebalance,
    summary: row.summary,
    createdAt: row.createdAt.toISOString(),
  };
}

function buildArenaPortfolioSummary(
  port: typeof arenaPortfolios.$inferSelect,
  rawPositions: Array<typeof arenaPositions.$inferSelect>,
  compMap: ReadonlyMap<string, HoldingPrice>,
  splits: ReadonlyMap<string, StockSplit[]>,
  indexByTicker: Map<string, SearchIndexEntry>,
  spyBenchmarks?: Record<string, number>
): ArenaPortfolioSummary {
  const isoDate = port.lockedAt.toISOString();
  const lastRebalancedIso = (port.lastRebalancedAt ?? port.lockedAt).toISOString();
  const resolvedPeriodKey = port.periodKey ?? isoDate.slice(0, 7);
  const finalReturnPct = port.finalReturnPct;
  const isFinalized = typeof finalReturnPct === "number";
  const isSp500IndexBot = rawPositions.length === 0 && isArenaIndexBot({ ...port, isBot: port.isBot === 1 });

  let weightedReturn = 0;
  let positions: ArenaPositionView[];
  if (isSp500IndexBot) {
    const spyReturn = isFinalized
      ? finalReturnPct
      : (spyBenchmarks?.[resolvedPeriodKey] ?? 0);
    weightedReturn = spyReturn;
    positions = [
      {
        ticker: "SPY",
        companyName: "SPDR S&P 500 ETF Trust",
        weightPct: 100,
        entryPrice: 100,
        currentPrice: Number((100 * (1 + spyReturn / 100)).toFixed(2)),
        returnPct: Number(spyReturn.toFixed(2)),
      },
    ];
  } else {
    positions = rawPositions.map((p) => {
      const live = compMap.get(p.ticker);
      const shareBasisDate = live?.priceAsOf && live.priceAsOf > p.shareBasisDate ? live.priceAsOf : p.shareBasisDate;
      const entryPrice = p.entryPrice / splitFactor(splits.get(p.ticker), p.shareBasisDate, shareBasisDate);
      const currentPrice = live?.price ?? entryPrice;
      const ret =
        entryPrice > 0
          ? ((currentPrice - entryPrice) / entryPrice) * 100
          : 0;
      weightedReturn += ret * (p.weightPct / 100);
      return {
        ticker: p.ticker,
        companyName: live ? normalizeCompanyName(live.name) : p.ticker,
        weightPct: p.weightPct,
        entryPrice,
        shareBasisDate,
        currentPrice,
        returnPct: Number(ret.toFixed(2)),
      };
    });
  }

  positions.sort((a, b) => b.weightPct - a.weightPct);

  const nav =
    typeof port.nav === "number" && Number.isFinite(port.nav) ? port.nav : 100;
  const liveTotalReturn = nav * (1 + weightedReturn / 100) - 100;

  return {
    id: port.id,
    handle: port.handle,
    title: port.title,
    thesis: port.thesis,
    isBot: port.isBot === 1,
    botTheme: port.botTheme,
    avatarIcon: port.avatarIcon ?? "compass",
    periodKey: resolvedPeriodKey,
    isFinalized,
    lockedAt: isoDate,
    lastRebalancedAt: lastRebalancedIso,
    nav: Number(nav.toFixed(2)),
    totalReturnPct: Number(
      (isFinalized ? finalReturnPct : liveTotalReturn).toFixed(2)
    ),
    ...computeArenaFundamentals(positions, indexByTicker),
    positions,
  };
}

/** Prices from the search index, with a direct lookup for held companies that have left it. */
async function loadHoldingPrices(db: AmberDb, searchIndex: readonly SearchIndexEntry[], tickers: string[]) {
  const prices = new Map<string, HoldingPrice>();
  for (const { ticker, name, price, priceAsOf } of searchIndex) {
    if (typeof price === "number" && priceAsOf) prices.set(ticker, { name, price, priceAsOf });
  }
  const missing = [...new Set(tickers)].filter((ticker) => !prices.has(ticker));
  if (missing.length > 0) {
    const rows = await db
      .select({ ticker: companies.ticker, name: companies.name, price: companies.price, priceAsOf: companies.priceAsOf })
      .from(companies)
      .where(inArray(companies.ticker, missing));
    for (const { ticker, ...holding } of rows) prices.set(ticker, holding);
  }
  return prices;
}

async function queryArenaLeaderboardFromDb(): Promise<ArenaPortfolioSummary[]> {
  const db = getDb();
  if (!db) return [];

  const [[portRows, posRows, splitRows], searchIndex, spyBenchmarks] =
    await Promise.all([
      db.batch([
        db.select().from(arenaPortfolios).orderBy(desc(arenaPortfolios.lockedAt)),
        db.select().from(arenaPositions),
        db.select().from(stockSplits),
      ]),
      getFundamentalsIndex(),
      getSpyBenchmarks(),
    ]);

  const indexByTicker = new Map(searchIndex.map((e) => [e.ticker, e]));
  const compMap = await loadHoldingPrices(db, searchIndex, posRows.map(({ ticker }) => ticker));
  const splits = groupSplits(splitRows);
  const posByPort = new Map<string, typeof posRows>();
  for (const p of posRows) {
    const list = posByPort.get(p.portfolioId) ?? [];
    list.push(p);
    posByPort.set(p.portfolioId, list);
  }

  const views: ArenaPortfolioSummary[] = [];
  for (const port of portRows) {
    const rawPositions = posByPort.get(port.id) ?? [];
    if (rawPositions.length === 0 && !isArenaIndexBot({ ...port, isBot: port.isBot === 1 })) continue;

    views.push(buildArenaPortfolioSummary(
      port,
      rawPositions,
      compMap,
      splits,
      indexByTicker,
      spyBenchmarks
    ));
  }

  return views.sort((a, b) => b.totalReturnPct - a.totalReturnPct);
}

export async function getArenaLeaderboard(): Promise<ArenaPortfolioSummary[]> {
  if (!isDbAvailable()) return [];
  const cachedFetch = sharedCache(
    async () => queryArenaLeaderboardFromDb(),
    ["amber-arena-leaderboard-v6"],
    { revalidate: 604800, tags: ["arena", "companies"] }
  );
  try {
    return await cachedFetch();
  } catch (err) {
    recordDbError(err);
    console.warn("[amber-repo] Arena query failed:", err);
    return [];
  }
}

/** Rebalance notes for every portfolio, so each visited portfolio page does not wake Neon. */
const getCachedArenaRebalances = sharedCache(
  async (): Promise<Record<string, ArenaRebalanceItem[]>> => {
    const db = getDb();
    if (!db) throw new Error("Arena rebalances need a database");
    const rows = await db.select().from(arenaRebalances).orderBy(desc(arenaRebalances.createdAt));
    const byPortfolio: Record<string, ArenaRebalanceItem[]> = {};
    for (const row of rows) (byPortfolio[row.portfolioId] ??= []).push(toArenaRebalanceItem(row));
    return byPortfolio;
  },
  ["amber-arena-rebalances-v1"],
  { revalidate: 604800, tags: ["arena"] }
);

export function warmArenaRebalances() {
  return getCachedArenaRebalances();
}

async function queryArenaPortfolioByIdFromDb(
  id: string,
  forSocialImage = false
): Promise<ArenaPortfolioView | null> {
  const db = getDb();
  if (!db) return null;

  const [port] = await db
    .select()
    .from(arenaPortfolios)
    .where(eq(arenaPortfolios.id, id))
    .limit(1);
  if (!port) return null;

  const [[rawPositions, rebRows, splitRows], searchIndex, spyBenchmarks] = await Promise.all([
    db.batch([
      db
        .select()
        .from(arenaPositions)
        .where(eq(arenaPositions.portfolioId, port.id)),
      db
        .select()
        .from(arenaRebalances)
        .where(eq(arenaRebalances.portfolioId, port.id))
        .orderBy(desc(arenaRebalances.createdAt)),
      db
        .select()
        .from(stockSplits)
        .where(inArray(stockSplits.ticker, db
          .select({ ticker: arenaPositions.ticker })
          .from(arenaPositions)
          .where(eq(arenaPositions.portfolioId, port.id)))),
    ]),
    getFundamentalsIndex({ forSocialImage }),
    port.finalReturnPct === null && isArenaIndexBot({ ...port, isBot: port.isBot === 1 })
      ? getSpyBenchmarks({ forSocialImage }) : undefined,
  ]);

  const indexByTicker = new Map(searchIndex.map((e) => [e.ticker, e]));
  const compMap = await loadHoldingPrices(db, searchIndex, rawPositions.map(({ ticker }) => ticker));
  return {
    ...buildArenaPortfolioSummary(port, rawPositions, compMap, groupSplits(splitRows), indexByTicker, spyBenchmarks),
    rebalances: rebRows.map(toArenaRebalanceItem),
  };
}

const getArenaPortfolioByIdCached = cache(async (
  id: string,
  forSocialImage: boolean
): Promise<ArenaPortfolioView | undefined> => {
  if (!isDbAvailable()) return undefined;
  if (!forSocialImage) {
    const listed = (await getArenaLeaderboard()).find((portfolio) => portfolio.id === id);
    const rebalances = listed && await getCachedArenaRebalances().catch(() => null);
    if (listed && rebalances) return { ...listed, rebalances: rebalances[id] ?? [] };
  }
  const cachedFetch = sharedCache(
    async () => queryArenaPortfolioByIdFromDb(id, forSocialImage),
    [forSocialImage ? "amber-arena-portfolio-og-v2" : "amber-arena-portfolio-v5", id],
    forSocialImage
      ? { revalidate: 604800 }
      : { revalidate: 604800, tags: ["arena", "companies"] }
  );
  try {
    return (await cachedFetch()) ?? undefined;
  } catch (err) {
    recordDbError(err);
    console.warn(`[amber-repo] Arena portfolio ${id} lookup failed:`, err);
    return undefined;
  }
});

export function getArenaPortfolioById(
  id: string,
  options?: { forSocialImage?: boolean }
): Promise<ArenaPortfolioView | undefined> {
  return getArenaPortfolioByIdCached(id, options?.forSocialImage ?? false);
}

async function fetchSpyBenchmarks(): Promise<Record<string, number>> {
  const res = await fetch(
    "https://query1.finance.yahoo.com/v8/finance/chart/SPY?range=3y&interval=1mo",
    {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; AmberFinance/1.0)" },
      signal: AbortSignal.timeout(8_000),
    }
  );
  if (!res.ok) throw new Error(`SPY benchmark returned HTTP ${res.status}`);
  const json = (await res.json()) as {
    chart?: {
      result?: Array<{
        meta?: { regularMarketPrice?: number };
        timestamp?: number[];
        indicators?: {
          adjclose?: Array<{ adjclose?: Array<number | null> }>;
          quote?: Array<{ close?: Array<number | null> }>;
        };
      }>;
    };
  };
  const r = json.chart?.result?.[0];
  if (!r) throw new Error("SPY benchmark has no price history");
  const ts = r.timestamp ?? [];
  const closes =
    r.indicators?.adjclose?.[0]?.adjclose ??
    r.indicators?.quote?.[0]?.close ??
    [];
  const monthly: Record<string, number> = {};
  for (let i = 0; i < ts.length; i++) {
    const c = closes[i];
    if (typeof c !== "number" || !Number.isFinite(c) || c <= 0) continue;
    const d = new Date(ts[i] * 1000);
    const ym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    monthly[ym] = c;
  }
  const latestPrice =
    r.meta?.regularMarketPrice ??
    closes.filter((x): x is number => typeof x === "number").at(-1);
  if (!latestPrice) throw new Error("SPY benchmark has no latest price");

  const pct = (start?: number, end?: number) =>
    start && end && start > 0
      ? Number((((end - start) / start) * 100).toFixed(2))
      : undefined;

  // Dynamically compute SPY benchmarks for current year, prior year, and recent 6 months
  const out: Record<string, number> = {};
  const now = new Date();
  const curYear = now.getUTCFullYear();
  const curMonth = now.getUTCMonth() + 1; // 1..12

  const ymKey = (y: number, m: number) => `${y}-${String(m).padStart(2, "0")}`;
  const prevYm = (y: number, m: number) => (m === 1 ? ymKey(y - 1, 12) : ymKey(y, m - 1));

  const curYtd = pct(monthly[ymKey(curYear - 1, 12)], latestPrice);
  if (typeof curYtd === "number") out[String(curYear)] = curYtd;

  const prevFullYr = pct(monthly[ymKey(curYear - 2, 12)], monthly[ymKey(curYear - 1, 12)]);
  if (typeof prevFullYr === "number") out[String(curYear - 1)] = prevFullYr;

  for (let offset = 0; offset < 6; offset++) {
    const d = new Date(Date.UTC(curYear, curMonth - 1 - offset, 1));
    const y = d.getUTCFullYear();
    const m = d.getUTCMonth() + 1;
    const key = ymKey(y, m);
    const startPrice = monthly[prevYm(y, m)];
    const endPrice = offset === 0 ? latestPrice : monthly[key];
    const val = pct(startPrice, endPrice);
    if (typeof val === "number") out[key] = val;
  }

  return out;
}

export async function getSpyBenchmarks(
  options?: { forSocialImage?: boolean }
): Promise<Record<string, number>> {
  const forSocialImage = options?.forSocialImage ?? false;
  const cachedFetch = sharedCache(
    async () => fetchSpyBenchmarks(),
    [forSocialImage ? "amber-spy-benchmarks-og-v1" : "amber-spy-benchmarks"],
    forSocialImage
      ? { revalidate: 604800 }
      : { revalidate: 604800, tags: ["arena"] }
  );
  try {
    return await cachedFetch();
  } catch (err) {
    console.warn("[amber-repo] SPY benchmarks unavailable:", err);
    return {};
  }
}

async function fetchDailyCloses(ticker: string, start: number, end: number, basis: "raw" | "adjusted" | "both") {
  const query = new URLSearchParams({
    period1: String(start),
    period2: String(end),
    interval: "1d",
    events: "split",
  });
  const symbol = encodeURIComponent(ticker.replace(/\./g, "-"));
  const response = await fetch(
    `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?${query}`,
    {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; AmberFinance/1.0)" },
      signal: AbortSignal.timeout(8_000),
    },
  );
  if (!response.ok) throw new Error(`Missing daily closes for ${ticker}`);
  const { chart } = await response.json() as {
    chart?: { result?: Array<{
      timestamp?: number[];
      events?: { splits?: YahooSplitEvents };
      indicators?: {
        adjclose?: Array<{ adjclose?: Array<number | null> }>;
        quote?: Array<{ close?: Array<number | null> }>;
      };
    }> };
  };
  const result = chart?.result?.[0];
  const timestamps = result?.timestamp;
  if (!timestamps?.length) throw new Error(`Empty daily closes for ${ticker}`);

  const rawCloses = basis !== "adjusted" ? result?.indicators?.quote?.[0]?.close : undefined;
  const adjustedCloses = basis !== "raw" ? result?.indicators?.adjclose?.[0]?.adjclose : undefined;
  const raw: Array<[string, number]> = [];
  const adjusted: Array<[string, number]> = [];
  const validPrice = (price: unknown): price is number =>
    typeof price === "number" && Number.isFinite(price) && price > 0;
  for (const [index, timestamp] of timestamps.entries()) {
    const close = rawCloses?.[index];
    const adjustedClose = adjustedCloses?.[index];
    const hasClose = validPrice(close);
    const hasAdjusted = validPrice(adjustedClose);
    if (!hasClose && !hasAdjusted) continue;
    const day = new Date(timestamp * 1000).toISOString().slice(0, 10);
    if (hasClose) raw.push([day, close]);
    if (hasAdjusted) adjusted.push([day, adjustedClose]);
  }
  return { raw, adjusted, splits: parseSplitEvents(result?.events?.splits) };
}

const getSpyDailyCloses = sharedCache(
  (year: number) => fetchDailyCloses(
    "SPY",
    arenaBenchmarkHistoryStart(Date.UTC(year, 0, 1) / 1000),
    Date.UTC(year + 1, 0, 1) / 1000,
    "both",
  ),
  ["amber-arena-spy-daily-v1"],
  { revalidate: 604800, tags: ["arena", "companies"] },
);

const getSpyDailyClosesForSocialImage = sharedCache(
  (year: number) => fetchDailyCloses(
    "SPY",
    arenaBenchmarkHistoryStart(Date.UTC(year, 0, 1) / 1000),
    Date.UTC(year + 1, 0, 1) / 1000,
    "both",
  ),
  ["amber-arena-spy-daily-og-v1"],
  { revalidate: 604800 },
);

function performanceYear(window: { start: number }) {
  return new Date(window.start * 1000).getUTCFullYear();
}

export async function getArenaEntryBenchmarks(
  portfolios: ArenaPortfolioSummary[],
): Promise<Record<string, number>> {
  const entries = portfolios.flatMap((portfolio) => {
    const window = arenaBenchmarkWindow(portfolio);
    return window ? [{ id: portfolio.id, window }] : [];
  });
  const years = [...new Set(entries.map(({ window }) => performanceYear(window)))];
  const results = await Promise.allSettled(years.map((year) => getSpyDailyCloses(year)));
  const byYear = new Map(results.flatMap((result, index) => result.status === "fulfilled"
    ? [[years[index], {
      raw: createArenaBenchmarkLookup(new Map(result.value.raw)),
      adjusted: createArenaBenchmarkLookup(new Map(result.value.adjusted)),
    }] as const]
    : []));
  const returnsByWindow = new Map<string, number | undefined>();
  return Object.fromEntries(entries.flatMap(({ id, window }) => {
    const key = `${window.start}/${window.end}/${window.isBot}`;
    if (!returnsByWindow.has(key)) {
      const series = byYear.get(performanceYear(window));
      const lookup = window.isBot ? series?.adjusted : series?.raw;
      returnsByWindow.set(key, lookup?.(window)?.spyReturn);
    }
    const benchmark = returnsByWindow.get(key);
    return benchmark === undefined ? [] : [[id, benchmark]];
  }));
}

async function fetchArenaPerformance(
  positions: Array<Pick<ArenaPositionView, "ticker" | "weightPct" | "entryPrice" | "shareBasisDate">>,
  window: NonNullable<ReturnType<typeof arenaPerformanceWindow>>,
  score: { nav: number; totalReturnPct: number; tracksBenchmark: boolean },
  forSocialImage = false,
) {
  const tickers = new Set<string>(["SPY"]);
  for (const position of positions) {
    if (position.weightPct !== 0) tickers.add(position.ticker);
  }
  const symbols = [...tickers];
  const quotes = await Promise.allSettled(symbols.map((ticker) => ticker === "SPY"
    ? (forSocialImage ? getSpyDailyClosesForSocialImage : getSpyDailyCloses)(performanceYear(window))
    // Closes reflect every split to date, so request the splits outside the period too.
    : fetchDailyCloses(ticker, arenaBenchmarkHistoryStart(window.start), Math.floor(Date.now() / 1000), window.isBot ? "adjusted" : "raw")));
  const series = new Map(quotes.flatMap((result, index) => result.status === "fulfilled"
    ? [[symbols[index], new Map(window.isBot ? result.value.adjusted : result.value.raw)] as const]
    : []));
  const splits = new Map(quotes.flatMap((result, index) => result.status === "fulfilled"
    ? [[symbols[index], result.value.splits] as const]
    : []));
  return buildArenaPerformance(positions.map((position) => position.shareBasisDate
    ? { ...position, entryPrice: position.entryPrice / splitFactor(splits.get(position.ticker), position.shareBasisDate) }
    : position), series, window, score);
}

export async function getArenaPerformance(
  portfolio: ArenaPortfolioView,
  options?: { forSocialImage?: boolean }
): Promise<ReturnType<typeof buildArenaPerformance>> {
  const window = arenaPerformanceWindow(portfolio);
  if (!window) return { curvePoints: [] };
  const forSocialImage = options?.forSocialImage ?? false;

  const cachedFetch = sharedCache(
    fetchArenaPerformance,
    [forSocialImage ? "amber-arena-scorecard-og-v1" : "amber-arena-scorecard-v3", portfolio.id],
    forSocialImage
      ? { revalidate: 604800 }
      : { revalidate: 604800, tags: ["arena", "companies"] }
  );
  const positions = window.includeHoldings
    ? portfolio.positions.map(({ ticker, weightPct, entryPrice, shareBasisDate }) => ({ ticker, weightPct, entryPrice, shareBasisDate }))
    : [];
  return await cachedFetch(positions, window, {
    nav: portfolio.nav,
    totalReturnPct: portfolio.totalReturnPct,
    tracksBenchmark: isArenaIndexBot(portfolio) && positions.length === 1 && positions[0].ticker === "SPY",
  }, forSocialImage);
}

export async function getArenaPortfoliosByHandle(
  rawHandle: string
): Promise<ArenaPortfolioSummary[]> {
  const normalized = rawHandle.trim().replace(/^@+/, "").toLowerCase();
  const all = await getArenaLeaderboard();
  return all.filter((p) => p.handle.toLowerCase() === normalized);
}
