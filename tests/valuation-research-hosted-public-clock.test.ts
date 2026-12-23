import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { selectScheduledPublicCapture } from "../scripts/valuation-research-hosted-public-clock.ts";
import { readProspectiveCalendar } from "../scripts/valuation-research-prospective-clock.ts";

const calendar = readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8")));
const firstFormationClose = "2026-12-31T21:00:00Z";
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
