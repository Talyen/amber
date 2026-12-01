import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { publicHostedCapturePhase } from "../scripts/valuation-research-public-hosted-capture.ts";
import { readProspectiveCalendar } from "../scripts/valuation-research-prospective-clock.ts";
import { loadPublicShadowRegistration } from "../scripts/valuation-research-public-shadow-registration.ts";

test("the hosted capture uses the registered decision, entry, and first review boundaries", () => {
  const calendar = readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8")));
  const scope = loadPublicShadowRegistration(calendar);
  const phase = (instant: string) => publicHostedCapturePhase(scope, 15, Date.parse(instant));
  assert.equal(phase("2026-12-31T04:59:59.999Z"), null);
  assert.equal(phase("2026-12-31T05:00:00.000Z"), "prepare");
  assert.equal(phase("2026-12-31T20:59:59.999Z"), "prepare");
  assert.equal(phase(scope.decision.closeAt), null);
  assert.equal(phase("2026-12-31T21:00:00.001Z"), "decision");
  assert.equal(phase("2027-01-04T20:59:59.999Z"), "decision");
  assert.equal(phase(scope.entry.closeAt), null);
  assert.equal(phase("2027-01-04T21:00:00.001Z"), "entry");
  assert.equal(phase("2027-01-15T21:00:00.000Z"), "entry");
  assert.equal(phase("2027-01-15T21:00:00.001Z"), null);
});
