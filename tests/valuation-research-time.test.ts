import assert from "node:assert/strict";
import { test } from "node:test";
import { asFiled, filingAvailableAt, ResearchCalendar } from "../scripts/valuation-research-time.ts";

test("point-in-time filtration respects the early close and dissemination lag", () => {
  const decision = { date: "2026-11-27", closeAt: "2026-11-27T18:00:00Z" };
  const original = { accession: "original", acceptedAt: "2026-11-27T12:59:00-05:00" };
  const later = { accession: "late", acceptedAt: "2026-11-27T13:01:00-05:00" };
  assert.equal(filingAvailableAt(original, decision), true);
  assert.equal(filingAvailableAt(later, decision), false);
  assert.equal(filingAvailableAt({ ...original, publishedAt: "2026-11-27T18:01:00Z" }, decision), false);
  assert.equal(filingAvailableAt({ accession: "date-only", publishedAt: decision.date }, decision), false);
  assert.equal(filingAvailableAt({ accession: "date-only", publishedAt: "2026-11-26" }, decision), true);
  const facts = [
    { accn: original.accession, end: "2026-09-30", value: 1 },
    { accn: later.accession, end: "2026-09-30", value: 2 },
    { accn: "missing", end: "2026-09-30", value: 3 },
  ];
  const filings = new Map([original, later].map((file) => [file.accession, file]));
  assert.deepEqual(asFiled(facts, filings, decision), [facts[0]]);
});

test("the supplied exchange calendar determines entry and leap-day anniversary sessions", () => {
  const calendar = new ResearchCalendar([
    { date: "2024-02-29", closeAt: "2024-02-29T21:00:00Z" },
    { date: "2024-03-01", closeAt: "2024-03-01T21:00:00Z" },
    { date: "2025-02-28", closeAt: "2025-02-28T21:00:00Z" },
    { date: "2025-03-03", closeAt: "2025-03-03T21:00:00Z" },
  ], "2024-02-29", "2025-03-03");
  assert.equal(calendar.nextSession("2024-02-29").date, "2024-03-01");
  assert.equal(calendar.anniversaryClose("2024-02-29", 1).date, "2025-02-28");
  assert.equal(calendar.anniversaryClose("2024-03-01", 1).date, "2025-03-03");
  assert.throws(() => calendar.nextSession("2025-03-03"), /No scheduled session/);
});
