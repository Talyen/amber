import assert from "node:assert/strict";
import { test } from "node:test";
import { planHostedPublicSec, selectPublicSecWork } from "../scripts/valuation-research-hosted-public-sec-dispatch.ts";
import { InvalidStoredResearchEvidence } from "../scripts/valuation-research-evidence-error.ts";
import type { SecAttemptStart, SecAttemptTask } from "../scripts/valuation-research-sec-attempt-store.ts";

test("an immature hosted public SEC plan performs no archive reads", async () => {
  const result = await planHostedPublicSec({ now: Date.parse("2026-12-02T12:00:00Z"),
    publicQuarters: async () => { throw new Error("Unexpected archive query"); } });
  assert.deepEqual(result, { status: "waiting-for-public-sec-work", matured: 0, pending: 0 });
});

test("a missing entry is reported and does not stop inspection of later cohorts", async () => {
  assert.deepEqual(await planHostedPublicSec({ now: Date.parse("2027-12-31T21:00:01Z"), publicQuarters: async () => [] }),
    { status: "public-sec-entry-evidence-incomplete", matured: 1, pending: 0, missingEntryQuarters: ["2026q4"] });
  const checked: string[] = [];
  await assert.rejects(planHostedPublicSec({ now: Date.parse("2028-04-15T15:00:00Z"),
    publicQuarters: async () => ["2027q1"],
    head: async (quarter) => { checked.push(quarter); throw new Error("Verified archive lookup"); } }), /Verified archive lookup/);
  assert.deepEqual(checked, ["2027q1"]);
});

test("one due cohort rotates a bounded batch of previously unattempted issuers", (t) => {
  const now = Date.parse("2028-01-02T15:00:00Z");
  t.mock.method(Date, "now", () => now);
  const task: SecAttemptTask = { series: "public", quarter: "2026q4", entrySha256: "a".repeat(64),
    decisionSha256: "b".repeat(64), horizon: 1, maturedAt: "2027-12-31T21:00:00.000Z" };
  const issuerIds = Array.from({ length: 30 }, (_, i) => String(i + 1).padStart(10, "0"));
  const start: SecAttemptStart = { schemaVersion: 1, phase: "started", attemptId: "123e4567-e89b-42d3-a456-426614174000",
    startedAt: "2028-01-02T14:00:00.000Z", series: task.series, quarter: task.quarter,
    entrySha256: task.entrySha256, decisionSha256: task.decisionSha256, horizon: task.horizon, issuerIds: issuerIds.slice(0, 3) };
  const result = selectPublicSecWork([{ task, issuers: issuerIds }], [start], now);
  assert.equal(result.length, 1);
  assert.equal(result[0].issuers.length, 24);
  assert.deepEqual(result[0].issuers, issuerIds.slice(3, 27));
  assert.deepEqual(selectPublicSecWork([{ task, issuers: issuerIds.slice(0, 3) }], [start], now), []);
});

test("an invalid stored capture is reported without exposing its source error", async () => {
  const head = { sequence: 1, kind: "entry" as const, parentSha256: "a".repeat(64), sha256: "b".repeat(64) };
  const result = await planHostedPublicSec({ now: Date.parse("2027-12-31T21:00:01Z"),
    publicQuarters: async () => ["2026q4"], head: async () => head,
    restore: async () => { throw new InvalidStoredResearchEvidence("private source detail"); } });
  assert.deepEqual(result, { status: "public-sec-cohort-evidence-invalid", matured: 1, pending: 0,
    cohortIssues: [{ quarter: "2026q4", issue: "invalid-capture" }] });
  assert.ok(!JSON.stringify(result).includes("private source detail"));
});
