import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { sha256 } from "../scripts/valuation-research-engine-archive.ts";
import { dispatchHostedHoldingMonth, hostedHoldingReadiness, planHostedHoldingSchedule } from "../scripts/valuation-research-hosted-holding-dispatch.ts";
import type { prepareHostedHoldingMonth } from "../scripts/valuation-research-hosted-holding-worker.ts";
import type { HostedHoldingAttempt, withHostedMarketMonthLock } from "../scripts/valuation-research-monthly-backup-store.ts";

const quarter = "2026q4", month = "2027-01";

test("hosted schedule catches up both cohorts and respects the pinned retry history", async (t) => {
  const clock = t.mock.method(Date, "now", () => Date.parse("2027-01-04T18:00:00Z"));
  const attempts: HostedHoldingAttempt[] = [
    { month: "2026-12", series: "public", day: "2027-01-05", status: "captured" },
    { month: "2026-12", series: "product", day: "2027-01-06", status: "captured" },
    { month: "2027-01", series: "public", day: "2027-04-02", status: "missing-source-responses" },
    { month: "2027-01", series: "product", day: "2027-04-01", status: "missing-source-responses" },
  ].map((attempt) => ({ ...attempt, quarter, sha256: "a".repeat(64), dividendRowsChecked: true }) as HostedHoldingAttempt);
  const dependencies = { publicQuarters: async () => [quarter], productEntries: async () => [quarter], attempts: async () => [] };
  assert.equal((await planHostedHoldingSchedule(dependencies)).status, "waiting-for-holding-window");
  clock.mock.mockImplementation(() => Date.parse("2027-04-02T17:00:00Z"));
  const result = await planHostedHoldingSchedule({ ...dependencies, publicQuarters: async () => [quarter, "2027q1"],
    attempts: async () => attempts });
  assert.deepEqual(result.tasks.map(({ quarter, month, series }) => [quarter, month, series]), [
    [quarter, "2027-02", ["public", "product"]],
    [quarter, "2027-03", ["public", "product"]],
    ["2027q1", "2027-03", ["public"]],
    [quarter, "2027-01", ["product"]],
  ]);
  attempts.push(...["2027-02-01", "2027-02-02"].map((day) => ({ ...attempts[3], day })));
  const exhausted = await planHostedHoldingSchedule({ ...dependencies, attempts: async () => attempts });
  assert.ok(exhausted.tasks.every((task) => task.month !== "2027-01"));
  const legacy = await planHostedHoldingSchedule({ ...dependencies, attempts: async () =>
    attempts.map((attempt) => attempt.month === "2026-12" ? { ...attempt, dividendRowsChecked: undefined } : attempt) });
  assert.deepEqual(legacy.tasks.find((task) => task.month === "2026-12")?.series, ["public", "product"]);
});

test("dispatch waits for registered completed windows and reads readiness without publishing", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2027-02-03T17:00:00Z"));
  let reads = 0;
  const operations = { head: async () => { reads++; return null; },
    productEntries: async () => { reads++; return []; }, list: async () => { reads++; return []; } };
  assert.equal((await hostedHoldingReadiness(quarter, "2027-02", operations)).status, "outside-completed-registered-window");
  assert.equal(reads, 0);
  assert.equal((await hostedHoldingReadiness(quarter, month, operations)).status, "awaiting-entry-evidence");
  assert.equal(reads, 3);
  assert.equal((await dispatchHostedHoldingMonth(quarter, month, operations)).status, "awaiting-entry-evidence");
  await assert.rejects(hostedHoldingReadiness("2026q3", month, operations), /starts in 2026q4/);
});

test("dispatch publishes only verified staged bytes while holding the scoped lock", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2027-02-03T17:00:00Z"));
  const bytes = Buffer.from("synthetic staged archive");
  let locked = false, saves = 0, stagedPath = "", corrupt = false;
  const lock: typeof withHostedMarketMonthLock = async (requestedMonth, callback) => {
    assert.equal(requestedMonth, month);
    if (locked) return { acquired: false };
    locked = true;
    try {
      const result = await callback(async (kind, payload) => {
        assert.ok(locked);
        assert.equal(kind, "registered");
        assert.deepEqual(payload, bytes);
        saves++;
        return { selectionSha256: "a".repeat(64), sha256: sha256(payload), benchmark: false,
          holdingReceipts: 1, recordedAt: "2027-02-03T17:00:00Z", status: "saved" as const };
      });
      return { acquired: true, result };
    } finally { locked = false; }
  };
  const prepare: typeof prepareHostedHoldingMonth = async (_root, staging, id, requestedMonth) => {
    assert.ok(locked);
    mkdirSync(staging, { recursive: true });
    stagedPath = join(staging, "verified.gz");
    writeFileSync(stagedPath, bytes);
    return { quarter: id, month: requestedMonth, results: [], staged: [{ month: requestedMonth, file: stagedPath,
      sha256: corrupt ? "0".repeat(64) : sha256(bytes), bytes: bytes.length, members: 2, holdingReceipts: 1, benchmark: false }] };
  };
  const operations = { head: async () => null, productEntries: async () => [quarter], list: async () => [], lock, prepare };
  const result = await dispatchHostedHoldingMonth(quarter, month, operations);
  assert.equal(result.status, "processed");
  assert.equal(saves, 1);
  assert.equal(existsSync(stagedPath), false);
  corrupt = true;
  await assert.rejects(dispatchHostedHoldingMonth(quarter, month, operations), /staged monthly backup changed/);
  assert.equal(saves, 1);
  assert.equal(existsSync(stagedPath), false);
  locked = true;
  assert.equal((await dispatchHostedHoldingMonth(quarter, month, operations)).status, "monthly-writer-running");
});
