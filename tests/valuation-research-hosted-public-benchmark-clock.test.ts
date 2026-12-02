import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { publicBenchmarkClock, publicBenchmarkWindows } from "../scripts/valuation-research-hosted-public-benchmark-clock.ts";
import { dispatchHostedPublicBenchmark } from "../scripts/valuation-research-hosted-public-benchmark-dispatch.ts";
import { readProspectiveCalendar } from "../scripts/valuation-research-prospective-clock.ts";
import { encode, sha256 } from "../scripts/valuation-research-engine-archive.ts";

const calendarSource = JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8"));
calendarSource.through = "2030-07-31";
const calendar = readProspectiveCalendar(calendarSource);
const calendarBytes = Buffer.from(encode(calendarSource));
const schedule = { calendar, calendarBytes, calendarSha256: sha256(calendarBytes) };
const firstClose = "2026-12-31T21:00:00Z";

test("benchmark preflight waits for both maturity and the end of its source month", () => {
  const at = (clock: string) => publicBenchmarkWindows(calendar, firstClose, 5, [3, 7], Date.parse(clock));
  assert.deepEqual(publicBenchmarkClock(Date.parse("2026-12-02T12:00:00Z")), { eligible: false, windows: [] });
  assert.deepEqual(publicBenchmarkClock(Date.parse("2029-06-01T12:00:00Z")), { eligible: false, windows: [] });
  assert.throws(() => publicBenchmarkClock(Date.parse("2030-01-05T12:00:00Z")), /calendar needs extension/);
  assert.deepEqual(at("2030-01-04T20:59:59Z"), []);
  assert.deepEqual(at("2030-01-04T21:00:00Z"), []);
  assert.deepEqual(at("2030-02-01T04:59:59Z"), []);
  assert.deepEqual(at("2030-02-01T05:00:00Z"), [{ quarter: "2026q4", horizon: 3, from: "2026-12-31",
    through: "2030-01-04", closeAt: "2030-01-04T21:00:00.000Z" }]);
});

test("scheduled selection bypasses current windows and advances past missing-source cohorts", async () => {
  let backups = 0, publishes = 0;
  const head = async () => ({ sequence: 1, kind: "entry" as const, parentSha256: "a".repeat(64), sha256: "b".repeat(64) });
  const options = { schedule, now: Date.parse("2030-05-04T15:00:00Z"), publicQuarters: async () => ["2026q4", "2027q1"], head };
  const current = await dispatchHostedPublicBenchmark({ ...options, complete: async () => true,
    backups: async () => { backups++; return []; },
    publish: async () => { throw new Error("A current checkpoint must not be published."); } });
  assert.equal(current.status, "benchmark-checkpoints-current");
  assert.equal(current.complete, 2);
  assert.equal(backups, 0);
  const next = await dispatchHostedPublicBenchmark({ ...options, complete: async () => false,
    backups: async (_kind, month) => {
      backups++;
      if (month === "2027-01") return [];
      return [{ month: month!, selectionSha256: "c".repeat(64), sha256: "d".repeat(64), benchmark: true,
        holdingReceipts: 0, recordedAt: "2030-05-01T00:00:00.000Z" }];
    },
    publish: async (quarter, horizon) => {
      publishes++;
      return { status: "stored" as const, quarter, horizon, entrySha256: "e".repeat(64), evidenceSha256: "f".repeat(64) };
    },
  });
  assert.equal(next.status, "benchmark-checkpoint-processed");
  if (next.status !== "benchmark-checkpoint-processed") throw new Error("Expected one processed benchmark.");
  assert.equal(next.quarter, "2027q1");
  assert.equal(next.horizon, 3);
  assert.equal(publishes, 1);
  assert.ok(backups > 0);
  const broken = await dispatchHostedPublicBenchmark({ ...options, complete: async (window) => {
    if (window.quarter === "2026q4") assert.fail("Private diagnostic");
    return false;
  }, backups: async (_kind, month) => [{ month: month!, selectionSha256: "c".repeat(64),
    sha256: "d".repeat(64), benchmark: true, holdingReceipts: 0, recordedAt: "2030-05-01T00:00:00.000Z" }],
  publish: async (quarter, horizon) => ({ status: "stored" as const, quarter, horizon,
    entrySha256: "e".repeat(64), evidenceSha256: "f".repeat(64) }) });
  assert.equal(broken.status, "benchmark-checkpoint-processed");
  if (broken.status !== "benchmark-checkpoint-processed") throw new Error("Expected a valid later cohort.");
  assert.equal(broken.quarter, "2027q1");
  assert.deepEqual(broken.invalidCheckpoints, [{ quarter: "2026q4", horizon: 3 }]);
  await assert.rejects(dispatchHostedPublicBenchmark({ ...options, complete: async () => {
    const error = new Error("Database connection failed") as NodeJS.ErrnoException;
    error.code = "ECONNREFUSED";
    throw error;
  } }), /Database connection failed/);
});
