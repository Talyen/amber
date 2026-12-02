import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { reviewMaturedCohorts, scoreProspectiveCheckpoint, type CheckpointReceipt } from "../scripts/valuation-research-checkpoint.ts";
import { sha256 } from "../scripts/valuation-research-hash.ts";
import { ResearchCalendar } from "../scripts/valuation-research-time.ts";

const fixture = JSON.parse(gunzipSync(readFileSync("tests/fixtures/public-checkpoint-replay-sec.json.gz")).toString("utf8"));
const input = fixture.input;
const calendar = new ResearchCalendar(fixture.calendar.sessions, fixture.calendar.from, fixture.calendar.through);
const findRetainedRaw = (hash: string) => { assert.ok(fixture.objects[hash]); return Buffer.from(fixture.objects[hash], "base64"); };
const score = (evidence = input.evidence) => scoreProspectiveCheckpoint({ ...input, evidence, calendar, directory: "", retainRaw: sha256, findRetainedRaw });

test("product checkpoint retains frozen size-band forecasts, controls, sources and missingness", () => {
  const scored = score();
  const groups = scored.fundamentalsBySize!;
  assert.equal(Object.values(groups).reduce((sum, group) => sum + group.roster, 0), input.forecasts.length);
  assert.equal(groups.unclassified.roster, 2);
  assert.equal(groups.small.cashFlowPerShare.paired, 1);
  assert.deepEqual(groups.small.cashFlowPerShare, scored.fundamentals!.cashFlowPerShare);
  assert.deepEqual(groups.small.revenue, scored.fundamentals!.revenue);
  assert.deepEqual(groups.small.cashFlowErrorDrivers, scored.fundamentals!.cashFlowErrorDrivers);
  assert.equal(groups.large.cashFlowPerShare.paired, 0);
  assert.equal(groups.mid.cashFlowPerShare.paired, 0);
  const missing = score({ ...input.evidence, rows: [] });
  assert.equal(missing.fundamentalsBySize!.small.roster, groups.small.roster);
  assert.equal(missing.fundamentalsBySize!.small.cashFlowPerShare.paired, 0);
  assert.equal(missing.fundamentalsBySize!.small.cashFlowErrorDrivers, undefined);
});

test("quarterly review reports size-band results and leaves older checkpoints readable", () => {
  const result = score();
  const receipt: CheckpointReceipt = { schemaVersion: 1, quarter: input.quarter.id,
    decisionManifestSha256: input.decisionManifestSha256, entrySha256: input.entrySha256,
    evidenceSha256: sha256("synthetic evidence"), recordedAt: new Date(input.now).toISOString(),
    calendarSha256: sha256("calendar"), scorerSha256: sha256("scorer"), runtime: process.version, result };
  const cohort = { quarter: input.quarter, digest: receipt.decisionManifestSha256, model: "b", prior: "a",
    investigateDrift: false, checkpoints: [receipt] };
  const report = (item: typeof cohort) => reviewMaturedCohorts({ cohorts: [item], calendar, now: input.now,
    minimumMaturedCohorts: 4 }).pairedEvidence.find(({ horizon }) => horizon === 1)!;
  const review = report(cohort);
  assert.equal(review.cohortsWithSizeEvidence, 1);
  const small = review.fundamentalsBySize!.small.find(({ target }) => target === "cash-flow-per-share")!;
  assert.equal(small.cohorts, 1);
  assert.equal(small.status, "below-monitoring-floor");
  assert.equal(small.cohortDifferences[0].pairedObservations, 1);
  assert.equal(review.fundamentalsBySize!.unclassified.find(({ target }) => target === "cash-flow-per-share")!.cohorts, 0);
  const previousResult = structuredClone(result);
  delete previousResult.fundamentalsBySize;
  const old = report({ ...cohort, checkpoints: [{ ...receipt, result: previousResult }] });
  assert.equal(old.cohortsWithSizeEvidence, undefined);
  assert.equal(old.fundamentalsBySize, undefined);
  assert.equal(old.targets.find(({ target }) => target === "cash-flow-per-share")!.cohorts, 1);
});
