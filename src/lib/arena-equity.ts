import { arenaPeriodBounds } from "./arena-period.ts";

type ArenaEquityEntry = {
  periodKey: string;
  lockedAt: string;
  lastRebalancedAt: string;
  isBot: boolean;
  rebalances: readonly unknown[];
};

export interface EquityCurvePoint {
  date: string;
  portfolioPct: number;
  spyPct: number;
}

export function isArenaIndexBot({ id, isBot, botTheme }: { id: string; isBot: boolean; botTheme: string | null }) {
  return isBot && (id.startsWith("bot-sp500-index") || botTheme === "Index Fund");
}

export function arenaClosingReturn(
  positions: readonly { ticker: string; weightPct: number; entryPrice: number }[],
  prices: ReadonlyMap<string, number>,
  nav: number,
) {
  let weightedReturn = 0;
  let hasAllocation = false;
  for (const { ticker, weightPct, entryPrice } of positions) {
    if (weightPct === 0) continue;
    const price = prices.get(ticker);
    if (!Number.isFinite(weightPct) || weightPct < 0 ||
      !Number.isFinite(entryPrice) || entryPrice <= 0 ||
      price === undefined || !Number.isFinite(price) || price <= 0) return;
    hasAllocation = true;
    weightedReturn += ((price - entryPrice) / entryPrice) * weightPct;
  }
  if (hasAllocation) {
    const entryNav = Number.isFinite(nav) ? nav : 100;
    const result = entryNav * (1 + weightedReturn / 100) - 100;
    if (Number.isFinite(result)) return Number(result.toFixed(2));
  }
}

export function arenaBenchmarkWindow(entry: Pick<ArenaEquityEntry, "periodKey" | "lockedAt" | "isBot">) {
  const bounds = arenaPeriodBounds(entry.periodKey);
  const lockedDay = Date.parse(entry.lockedAt.slice(0, 10) + "T00:00:00Z") / 1000;
  if (!bounds || !Number.isFinite(lockedDay) || lockedDay >= bounds.end) return null;
  return {
    start: Math.max(bounds.start, lockedDay),
    end: bounds.end,
    monthly: entry.periodKey.length === 7,
    // Bot entry prices are seeded from adjusted month-end history.
    isBot: entry.isBot,
  };
}

export function arenaPerformanceWindow(entry: ArenaEquityEntry) {
  const window = arenaBenchmarkWindow(entry);
  if (!window) return null;
  return {
    ...window,
    // Arena only stores the current holdings, so a rebalance leaves no historical curve.
    includeHoldings: entry.rebalances.length === 0 &&
      (entry.isBot || entry.lastRebalancedAt <= entry.lockedAt),
  };
}

type BenchmarkWindow = NonNullable<ReturnType<typeof arenaBenchmarkWindow>>;

export function createArenaBenchmarkLookup(spy: ReadonlyMap<string, number>) {
  let sortedDays: string[] | undefined;

  function firstOnOrAfter(days: string[], timestamp: number) {
    const target = new Date(timestamp * 1000).toISOString().slice(0, 10);
    let low = 0;
    let high = days.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (days[mid] < target) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  return (window: BenchmarkWindow) => {
    const days = sortedDays ??= [...spy.keys()].sort();
    const start = firstOnOrAfter(days, window.start);
    const end = firstOnOrAfter(days, window.end);
    if (start === 0 || start >= end) return;
    // Entries use an already saved closing quote. Match it to the preceding trading close.
    const spyBase = spy.get(days[start - 1])!;
    const lastDay = days[end - 1];
    const spyReturnOn = (day: string) => Number(((spy.get(day)! / spyBase - 1) * 100).toFixed(2));
    return { daysInWindow: () => days.slice(start, end), lastDay, spyBase, spyReturnOn, spyReturn: spyReturnOn(lastDay) };
  };
}

export function arenaBenchmark(spy: ReadonlyMap<string, number>, window: BenchmarkWindow) {
  const result = createArenaBenchmarkLookup(spy)(window);
  if (!result) return;
  const { daysInWindow, ...benchmark } = result;
  return { ...benchmark, days: daysInWindow() };
}

export function buildArenaPerformance(
  positions: readonly { ticker: string; weightPct: number; entryPrice: number }[],
  series: ReadonlyMap<string, ReadonlyMap<string, number>>,
  window: NonNullable<ReturnType<typeof arenaPerformanceWindow>>,
  { nav, totalReturnPct, tracksBenchmark }: { nav: number; totalReturnPct: number; tracksBenchmark?: boolean },
): { spyReturn?: number; curvePoints: EquityCurvePoint[] } {
  const spy = series.get("SPY");
  const benchmark = spy && arenaBenchmark(spy, window);
  if (!benchmark) return { curvePoints: [] };
  const { days, lastDay, spyReturnOn, spyReturn } = benchmark;
  if (!window.includeHoldings || positions.length === 0 || days.length < 2) {
    return { spyReturn, curvePoints: [] };
  }

  const startPrices = positions.map((position) => ({
    ...position,
    // The index bot's displayed entry is normalized to 100. Its price series is in dollars.
    entryPrice: tracksBenchmark ? benchmark.spyBase : position.entryPrice,
    prices: series.get(position.ticker),
  }));
  const points: EquityCurvePoint[] = [];
  for (const date of days) {
    let weightedReturn = 0;
    let hasAllPrices = true;
    for (const { entryPrice, prices, weightPct } of startPrices) {
      const price = prices?.get(date);
      if (weightPct === 0) continue;
      if (!price || entryPrice <= 0) {
        hasAllPrices = false;
        break;
      }
      weightedReturn += weightPct * (price / entryPrice - 1);
    }
    // End at the saved live or finalized score shown on the scorecard.
    if (hasAllPrices || date === lastDay) {
      const portfolioPct = date === lastDay
        ? totalReturnPct
        : Number((nav * (1 + weightedReturn / 100) - 100).toFixed(2));
      points.push({
        date,
        portfolioPct,
        spyPct: spyReturnOn(date),
      });
    }
  }

  if (points.length < 2) return { spyReturn, curvePoints: [] };
  if (window.monthly || points[0].date.slice(0, 7) === lastDay.slice(0, 7)) {
    return { spyReturn, curvePoints: points };
  }
  // Keep the entry-day baseline and the last available close in each later month.
  const entryMonth = points[0].date.slice(0, 7);
  const monthEnds = new Map<string, EquityCurvePoint>();
  for (const point of points) {
    const month = point.date.slice(0, 7);
    if (month > entryMonth) monthEnds.set(month, point);
  }
  const curvePoints = [points[0], ...monthEnds.values()].map((point) => ({
    ...point,
    date: point.date.slice(0, 7),
  }));
  return { spyReturn, curvePoints };
}
