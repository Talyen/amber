import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { collectBenchmarkMonth, completedBenchmarkMonths } from "../scripts/valuation-research-benchmark-archive.ts";
import { readProspectiveCalendar } from "../scripts/valuation-research-prospective-clock.ts";

const calendar = readProspectiveCalendar(JSON.parse(readFileSync(
  new URL("../research/valuation/prospective-calendar.json", import.meta.url), "utf8",
)));

test("benchmark collection uses completed exchange months and a shared trading session", () => {
  const months = (date: string) => completedBenchmarkMonths(calendar, "2026-12", Date.parse(date));
  assert.deepEqual(months("2027-01-01T04:59:59Z"), []);
  assert.deepEqual(months("2027-01-01T05:00:00Z"), [{ month: "2026-12", from: "2026-11-30", through: "2026-12-31" }]);
  assert.deepEqual(months("2027-02-01T05:00:00Z"), [
    { month: "2026-12", from: "2026-11-30", through: "2026-12-31" },
    { month: "2027-01", from: "2026-12-31", through: "2027-01-29" },
  ]);
});

test("callable collector uses the supplied workspace when no registered month is due", () => {
  const root = mkdtempSync(join(tmpdir(), "benchmark-worker-plan-"));
  try {
    const result = collectBenchmarkMonth(join(root, "workspace"), "research/valuation/prospective-calendar.json", "2099-01");
    assert.equal(result.status, "waiting-for-completed-benchmark-month");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
