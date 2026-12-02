import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { exchangeDate } from "../src/lib/market-price.ts";
import { prospectiveQuarter, readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";
import type { ResearchCalendar } from "./valuation-research-time.ts";

type Horizon = 3 | 5 | 7;
export type PublicBenchmarkWindow = { quarter: string; horizon: Horizon; from: string; through: string; closeAt: string };
const quarterIndex = (date: string) => {
  const [year, month] = date.split("-").map(Number);
  return year * 4 + Math.floor((month - 1) / 3);
};

/** Calendar-only preflight. A closed month can still lack hosted source evidence. */
export function publicBenchmarkWindows(calendar: ResearchCalendar, firstFormationClose: string,
  primary: number, sensitivities: readonly number[], now: number): PublicBenchmarkWindow[] {
  assert.ok(Number.isFinite(now) && Number.isFinite(Date.parse(firstFormationClose)));
  const horizons = [primary, ...sensitivities].sort((a, b) => a - b);
  assert.deepEqual(horizons, [3, 5, 7], "The registered public benchmark horizons changed.");
  const today = exchangeDate(now);
  const earliest = new Date(firstFormationClose);
  earliest.setUTCFullYear(earliest.getUTCFullYear() + horizons[0]);
  earliest.setUTCHours(0, 0, 0, 0);
  if (now < earliest.getTime()) return [];
  assert.ok(today <= calendar.through, "The registered exchange calendar needs extension.");
  const first = quarterIndex(exchangeDate(Date.parse(firstFormationClose)));
  const due: PublicBenchmarkWindow[] = [];
  for (let index = first; index <= quarterIndex(today); index++) {
    const quarter = `${Math.floor(index / 4)}q${index % 4 + 1}`;
    let scope: ReturnType<typeof prospectiveQuarter>;
    try { scope = prospectiveQuarter(calendar, quarter); }
    catch (error) {
      if (error instanceof Error && /^(Exchange schedule does not cover|No scheduled session through)/.test(error.message)) continue;
      throw error;
    }
    if (index === first) assert.equal(Date.parse(scope.decision.closeAt), Date.parse(firstFormationClose), "The first registered close changed.");
    for (const value of horizons) {
      const decision = calendar.coveredAnniversaryClose(scope.decision.date, value);
      const execution = calendar.coveredAnniversaryClose(scope.entry.date, value);
      if (decision && execution && Date.parse(execution.closeAt) <= now && execution.date.slice(0, 7) < today.slice(0, 7)) {
        due.push({ quarter, horizon: value as Horizon, from: scope.decision.date, through: execution.date, closeAt: execution.closeAt });
      }
    }
  }
  return due;
}

export function publicBenchmarkClock(now = Date.now()) {
  const calendar = readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8")));
  const { schedule } = JSON.parse(readFileSync("research/valuation/prospective-registration.json", "utf8")) as {
    schedule: { firstFormationClose: string; primaryPortfolioHorizonYears: number; returnSensitivityHorizonsYears: number[] };
  };
  const windows = publicBenchmarkWindows(calendar, schedule.firstFormationClose, schedule.primaryPortfolioHorizonYears,
    schedule.returnSensitivityHorizonsYears, now);
  return { eligible: windows.length > 0, windows };
}

if (import.meta.main) {
  try { console.log(JSON.stringify(publicBenchmarkClock())); }
  catch (error) { console.error(error instanceof Error ? error.message : "Public benchmark clock failed."); process.exitCode = 1; }
}
