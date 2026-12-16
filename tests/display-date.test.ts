import test from "node:test";
import assert from "node:assert/strict";
import { shortDate, withoutTrailingDate } from "../src/lib/display-date.ts";

test("shortDate drops the year only for the current year", () => {
  const now = new Date(2026, 11, 14);
  assert.equal(shortDate("2026-12-04", now), "Dec 4");
  assert.equal(shortDate("2025-02-18", now), "Feb 18, 2025");
  assert.equal(shortDate("soon", now), "soon");
});

test("withoutTrailingDate removes only a trailing ISO date", () => {
  assert.equal(withoutTrailingDate("New tariff disclosure in latest 10-Q (2026-12-04)"), "New tariff disclosure in latest 10-Q");
  assert.equal(withoutTrailingDate("Share count shrank 3.1%/yr over 4 years"), "Share count shrank 3.1%/yr over 4 years");
});

test("shortDate leaves impossible calendar dates unchanged", () => {
  const now = new Date(2026, 11, 14);
  for (const date of ["2026-13-01", "2026-02-29", "2026-04-31", "2026-12-00"]) {
    assert.equal(shortDate(date, now), date);
  }
  assert.equal(shortDate("2024-02-29T12:00:00Z", now), "Feb 29, 2024");
});
