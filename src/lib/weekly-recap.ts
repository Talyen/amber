import type { MarketFilingDiffItem, MarketInsiderFeedItem } from "../data/repository.ts";

export interface WeeklyRecap {
  weekStart: string;
  weekEnd: string;
  label: string;
  diffs: MarketFilingDiffItem[];
  insiderBuys: MarketInsiderFeedItem[];
  totalInsiderBuyM: number; // $M
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function weekStartMonday(isoDate: string): string | null {
  if (!ISO_DATE_RE.test(isoDate)) return null;
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (Number.isNaN(dt.getTime())) return null;
  const day = dt.getUTCDay(); // 0=Sun..6=Sat
  const offsetToMonday = day === 0 ? -6 : 1 - day;
  dt.setUTCDate(dt.getUTCDate() + offsetToMonday);
  return dt.toISOString().slice(0, 10);
}

export function addUtcDays(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

export function formatLongUtcDate(isoDate: string): string {
  if (!ISO_DATE_RE.test(isoDate)) return isoDate;
  const [y, m, d] = isoDate.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

export function buildWeeklyRecaps(
  diffs: readonly MarketFilingDiffItem[],
  insiders: readonly MarketInsiderFeedItem[],
  maxWeeks = 12
): WeeklyRecap[] {
  const byWeek = new Map<
    string,
    { diffs: MarketFilingDiffItem[]; insiderBuys: MarketInsiderFeedItem[] }
  >();

  const ensureWeek = (weekStart: string) => {
    let bucket = byWeek.get(weekStart);
    if (!bucket) {
      bucket = { diffs: [], insiderBuys: [] };
      byWeek.set(weekStart, bucket);
    }
    return bucket;
  };

  for (const diff of diffs) {
    if (diff.materiality !== "High" && diff.materiality !== "Medium") continue;
    const wk = weekStartMonday(diff.filingDate);
    if (!wk) continue;
    ensureWeek(wk).diffs.push(diff);
  }

  for (const trade of insiders) {
    if (trade.transactionType !== "Buy") continue;
    if (!Number.isFinite(trade.totalValue) || trade.totalValue <= 0) continue;
    const wk = weekStartMonday(trade.filingDate);
    if (!wk) continue;
    ensureWeek(wk).insiderBuys.push(trade);
  }

  const materialityRank = (m: MarketFilingDiffItem["materiality"]) =>
    m === "High" ? 0 : m === "Medium" ? 1 : 2;

  return Array.from(byWeek.entries())
    .sort(([a], [b]) => b.localeCompare(a))
    .slice(0, maxWeeks)
    .map(([weekStart, bucket]) => {
      const sortedDiffs = [...bucket.diffs].sort(
        (a, b) =>
          materialityRank(a.materiality) - materialityRank(b.materiality) ||
          b.filingDate.localeCompare(a.filingDate) ||
          a.ticker.localeCompare(b.ticker)
      );
      const sortedBuys = [...bucket.insiderBuys].sort(
        (a, b) => b.totalValue - a.totalValue || b.filingDate.localeCompare(a.filingDate)
      );
      const totalInsiderBuyM = sortedBuys.reduce((sum, item) => sum + item.totalValue, 0);
      return {
        weekStart,
        weekEnd: addUtcDays(weekStart, 6),
        label: `Week of ${formatLongUtcDate(weekStart)}`,
        diffs: sortedDiffs,
        insiderBuys: sortedBuys,
        totalInsiderBuyM,
      };
    });
}
