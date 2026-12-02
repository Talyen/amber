import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { exchangeDate } from "../src/lib/market-price.ts";
import { prospectiveQuarter, readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";
import type { ResearchCalendar } from "./valuation-research-time.ts";

type Horizon = 1 | 3 | 5;
export type PublicSecMaturity = { quarter: string; horizon: Horizon; closeAt: string };
const quarterIndex = (date: string) => {
  const [year, month] = date.split("-").map(Number);
  return year * 4 + Math.floor((month - 1) / 3);
};

/** Calendar-only preflight. It does not assert that any capture or issuer exists. */
export function publicSecMaturedWindows(calendar: ResearchCalendar, firstFormationClose: string,
  horizons: readonly number[], now: number): PublicSecMaturity[] {
  assert.ok(Number.isFinite(now) && Number.isFinite(Date.parse(firstFormationClose)));
  assert.deepEqual(horizons, [1, 3, 5], "The registered public SEC horizons changed.");
  const today = exchangeDate(now);
  assert.ok(today <= calendar.through, "The registered exchange calendar needs extension.");
  const first = quarterIndex(exchangeDate(Date.parse(firstFormationClose)));
  const current = quarterIndex(today);
  const due: PublicSecMaturity[] = [];
  for (let index = first; index <= current; index++) {
    const quarter = `${Math.floor(index / 4)}q${index % 4 + 1}`;
    let scope: ReturnType<typeof prospectiveQuarter>;
    try { scope = prospectiveQuarter(calendar, quarter); }
    catch (error) {
      if (error instanceof Error && /^(Exchange schedule does not cover|No scheduled session through)/.test(error.message)) continue;
      throw error;
    }
    if (index === first) assert.equal(Date.parse(scope.decision.closeAt), Date.parse(firstFormationClose), "The first registered close changed.");
    for (const value of horizons) {
      const horizon = value as Horizon;
      const decision = calendar.coveredAnniversaryClose(scope.decision.date, horizon);
      const end = horizon === 1 ? decision : calendar.coveredAnniversaryClose(scope.entry.date, horizon);
      if (decision && end && Date.parse(end.closeAt) <= now) due.push({ quarter, horizon, closeAt: end.closeAt });
    }
  }
  return due;
}

export function publicSecClock(now = Date.now()) {
  const calendar = readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8")));
  const registration = JSON.parse(readFileSync("research/valuation/prospective-registration.json", "utf8")) as {
    schedule: { firstFormationClose: string; fundamentalHorizonsYears: number[] };
  };
  const windows = publicSecMaturedWindows(calendar, registration.schedule.firstFormationClose,
    registration.schedule.fundamentalHorizonsYears, now);
  return { eligible: windows.length > 0, windows };
}

if (import.meta.main) {
  try { console.log(JSON.stringify(publicSecClock())); }
  catch (error) { console.error(error instanceof Error ? error.message : "Public SEC clock failed."); process.exitCode = 1; }
}
