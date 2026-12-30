import { cache } from "react";
import { and, eq, gte, gt, inArray, lte } from "drizzle-orm";
import { cachedDbQuery, shareInFlight, type AmberDb } from "@/data/db-cache";
import {
  getSortedStaticFilingDiffs,
  selectMarketFilingDiffs,
  toMarketFilingDiff,
} from "@/data/filing-diffs-repository";
import { getStaticInsiderTrades, toInsiderTradeItem } from "@/data/insiders-repository";
import { filingDiffs, insiderTrades } from "@/db/schema";
import {
  addUtcDays,
  buildWeeklyRecaps,
  summarizeWeeklyRecap,
  weekStartMonday,
  type WeeklyRecap,
  type WeeklyRecapSummary,
} from "@/lib/weekly-recap";

const RECAP_WEEKS = 16;
const RECAP_TAGS = ["filings", "insiders"];

export interface WeeklyRecapPage {
  recap: WeeklyRecap;
  newer: WeeklyRecapSummary | null;
  older: WeeklyRecapSummary | null;
}

const today = () => new Date().toISOString().slice(0, 10);
const earliestRecapWeek = () => addUtcDays(weekStartMonday(today())!, -7 * (RECAP_WEEKS - 1));

/** Warming several weeks at once needs these rows for every page, so load them together. */
function querySummaries(db: AmberDb): Promise<WeeklyRecapSummary[]> {
  return shareInFlight(["weekly-recap-summaries"], () => loadSummaries(db));
}

async function loadSummaries(db: AmberDb): Promise<WeeklyRecapSummary[]> {
  const since = earliestRecapWeek();
  const [diffs, trades] = await db.batch([
    db.select({ ticker: filingDiffs.ticker, filingDate: filingDiffs.filingDate, materiality: filingDiffs.materiality })
      .from(filingDiffs)
      .where(and(inArray(filingDiffs.materiality, ["High", "Medium"]), gte(filingDiffs.filingDate, since))),
    db.select({
      ticker: insiderTrades.ticker,
      filingDate: insiderTrades.filingDate,
      transactionType: insiderTrades.transactionType,
      totalValue: insiderTrades.totalValue,
    })
      .from(insiderTrades)
      .where(and(eq(insiderTrades.transactionType, "Buy"), gte(insiderTrades.filingDate, since))),
  ]);
  return buildWeeklyRecaps(diffs, trades, RECAP_WEEKS).map(summarizeWeeklyRecap);
}

async function staticRecaps(): Promise<WeeklyRecap[]> {
  const [diffs, trades] = await Promise.all([getSortedStaticFilingDiffs(), getStaticInsiderTrades()]);
  const insiders = Object.entries(trades).flatMap(([ticker, items]) => items.map((item) => ({ ...item, ticker })));
  return buildWeeklyRecaps(diffs, insiders, RECAP_WEEKS);
}

function toPage(recap: WeeklyRecap | undefined, weeks: WeeklyRecapSummary[]): WeeklyRecapPage | null {
  if (!recap) return null;
  return {
    recap,
    newer: weeks.findLast((week) => week.weekStart > recap.weekStart) ?? null,
    older: weeks.find((week) => week.weekStart < recap.weekStart) ?? null,
  };
}

/** Weeks with notable filings or insider purchases, newest first. */
export function getWeeklyRecapSummaries(): Promise<WeeklyRecapSummary[]> {
  return cachedDbQuery({
    key: ["amber-weekly-recap-summaries-v1"],
    tags: RECAP_TAGS,
    query: querySummaries,
    fallback: async () => (await staticRecaps()).map(summarizeWeeklyRecap),
  });
}

export const getWeeklyRecapPage = cache(async (week: string): Promise<WeeklyRecapPage | null> => {
  if (weekStartMonday(week) !== week || week > today()) return null;
  // A week that ended more than 3 days ago is settled, so nightly runs do not purge it.
  const settled = addUtcDays(week, 9) < today();
  return cachedDbQuery({
    key: ["amber-weekly-recap-v1", week, settled ? "settled" : "open"],
    tags: settled ? undefined : RECAP_TAGS,
    query: async (db) => {
      if (week < earliestRecapWeek()) return null;
      const weekEnd = addUtcDays(week, 6);
      const [weeks, diffs, trades] = await Promise.all([
        querySummaries(db),
        selectMarketFilingDiffs(db).where(and(
          inArray(filingDiffs.materiality, ["High", "Medium"]),
          gte(filingDiffs.filingDate, week),
          lte(filingDiffs.filingDate, weekEnd),
        )),
        db.select().from(insiderTrades).where(and(
          eq(insiderTrades.transactionType, "Buy"),
          gt(insiderTrades.totalValue, 0),
          gte(insiderTrades.filingDate, week),
          lte(insiderTrades.filingDate, weekEnd),
        )),
      ]);
      const insiders = trades.map((row) => ({ ...toInsiderTradeItem(row), ticker: row.ticker }));
      return toPage(buildWeeklyRecaps(diffs.map(toMarketFilingDiff), insiders, 1)[0], weeks);
    },
    fallback: async () => {
      const recaps = await staticRecaps();
      return toPage(recaps.find((recap) => recap.weekStart === week), recaps.map(summarizeWeeklyRecap));
    },
  });
});
