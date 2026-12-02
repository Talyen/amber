import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { publicSecMaturedWindows } from "../scripts/valuation-research-hosted-public-sec-clock.ts";
import { readProspectiveCalendar } from "../scripts/valuation-research-prospective-clock.ts";

const calendar = readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8")));
const first = "2026-12-31T21:00:00Z";

test("public SEC preflight waits for the registered one-year exchange close", () => {
  assert.deepEqual(publicSecMaturedWindows(calendar, first, [1, 3, 5], Date.parse("2027-12-31T20:59:59Z")), []);
  assert.deepEqual(publicSecMaturedWindows(calendar, first, [1, 3, 5], Date.parse("2027-12-31T21:00:00Z")),
    [{ quarter: "2026q4", horizon: 1, closeAt: "2027-12-31T21:00:00.000Z" }]);
  assert.throws(() => publicSecMaturedWindows(calendar, first, [1, 5], Date.parse("2027-12-31T21:00:00Z")), /horizons changed/);
});
