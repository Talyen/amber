import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { selectScheduledPublicCapture } from "../scripts/valuation-research-hosted-public-clock.ts";
import { readProspectiveCalendar, prospectiveQuarter } from "../scripts/valuation-research-prospective-clock.ts";

const calendar = readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8")));
const firstFormationClose = "2026-12-31T21:00:00Z";
const day = 86_400_000;
const hour = 3_600_000;
const minute = 60_000;
type Phase = Parameters<typeof selectScheduledPublicCapture>[4];

function scheduled(iso: string, phase: Phase) {
  return selectScheduledPublicCapture(calendar, firstFormationClose, 15, Date.parse(iso), phase);
}

test("hosted public selection follows the exchange clock across years and early closes", () => {
  assert.equal(scheduled("2026-12-31T19:23:00Z", "prepare").quarter, "2026q4");
  assert.equal(scheduled("2027-01-04T19:11:00Z", "decision").quarter, "2026q4");
  assert.equal(scheduled("2027-01-04T21:00:00Z", "entry").quarter, null);
  assert.equal(scheduled("2027-01-15T22:23:00Z", "entry").phase, "closure");
  assert.equal(scheduled("2027-01-16T22:23:00Z", "entry").quarter, null);
  assert.equal(scheduled("2027-06-30T14:23:00Z", "prepare").quarter, "2027q2");
  assert.equal(scheduled("2028-07-03T15:11:00Z", "decision").quarter, "2028q2");
  assert.equal(scheduled("2028-07-03T18:11:00Z", "decision").quarter, null);
  assert.equal(scheduled("2028-07-03T18:11:00Z", "entry").quarter, "2028q2");
  assert.equal(scheduled("2028-12-29T16:23:00Z", "prepare").status, "waiting-for-exchange-calendar");
  assert.equal(scheduled("2029-01-02T16:23:00Z", "decision").status, "waiting-for-exchange-calendar");
});

function cronFieldMatches(field: string, value: number) {
  return field === "*" || field.split(",").some((segment) => {
    const [first, last = first] = segment.split("-").map(Number);
    return first <= value && value <= last;
  });
}

function scheduledRunsBetween(confirmedCrons: string[], from: number, until: number) {
  const matches: number[] = [];
  for (let time = Math.ceil(from / minute) * minute; time < until; time += minute) {
    const date = new Date(time);
    const values = [date.getUTCMinutes(), date.getUTCHours(), date.getUTCDate(), date.getUTCMonth() + 1, date.getUTCDay()];
    if (confirmedCrons.some((cron) => cron.split(" ").every((field, index) => cronFieldMatches(field, values[index])))) matches.push(time);
  }
  return matches;
}

test("both workflows have an eligible run at every registered decision and entry through the last complete quarter", () => {
  const crons = (name: string) => [...readFileSync(`.github/workflows/valuation-public-${name}.yml`, "utf8")
    .matchAll(/^    - cron: "([^"]+)"$/gm)].map((match) => match[1]);
  const prepare = crons("preparation");
  const market = crons("capture").slice(0, 2);
  const entries = crons("capture").slice(2);
  for (const quarter of ["2026q4", "2027q1", "2027q2", "2027q3", "2027q4", "2028q1", "2028q2", "2028q3"]) {
    const scope = prospectiveQuarter(calendar, quarter);
    const decision = Date.parse(scope.decision.closeAt);
    const entry = Date.parse(scope.entry.closeAt);
    const select = (runs: number[], phase: Phase) => runs.filter((time) =>
      selectScheduledPublicCapture(calendar, firstFormationClose, 15, time, phase).quarter === quarter);
    assert.ok(select(scheduledRunsBetween(prepare, decision - 12 * hour, decision), "prepare").length >= 3, quarter);
    assert.ok(select(scheduledRunsBetween(market, decision + 1, decision + 6 * hour), "decision").length, quarter);
    assert.ok(select(scheduledRunsBetween(market, entry - 2 * hour, entry), "decision").length, quarter);
    assert.ok(select(scheduledRunsBetween(entries, entry + 1, entry + 6 * hour), "entry").length, quarter);
    assert.ok(select(scheduledRunsBetween(entries, decision + 12 * day, decision + 15 * day), "entry").length, quarter);
    const closure = select(scheduledRunsBetween(entries, decision + 15 * day + 1, decision + 16 * day), "entry");
    assert.equal(closure.length, 1, `${quarter} should have one bounded closure run`);
    assert.equal(selectScheduledPublicCapture(calendar, firstFormationClose, 15, closure[0], "entry").phase, "closure");
  }
});
