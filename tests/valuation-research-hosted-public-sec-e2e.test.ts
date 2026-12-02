import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "pg";
import { makePublicSecFixture } from "./helpers/public-sec-fixture.ts";
import { publicHoldingCohortPath } from "../scripts/valuation-research-holding-collection.ts";
import { dispatchHostedPublicSec } from "../scripts/valuation-research-hosted-public-sec-dispatch.ts";
import { hostedPublicSplitReview, reconcileHostedPublicSplits } from "../scripts/valuation-research-hosted-split-review.ts";
import { latestHostedMarketSplitSnapshot, saveHostedMarketSplitSnapshot } from "../scripts/valuation-research-market-split-archive.ts";
import { listHostedPublicCheckpointSeries, restoreHostedPublicCheckpoints } from "../scripts/valuation-research-public-checkpoint-store.ts";
import { scorePublicCheckpointReplay } from "../scripts/valuation-research-public-checkpoint-replay.ts";
import { listHostedSecAttempts, loadHostedSecAttemptSources } from "../scripts/valuation-research-sec-attempt-store.ts";
import { sha256 } from "../scripts/valuation-research-engine-archive.ts";
import { InvalidStoredResearchEvidence } from "../scripts/valuation-research-evidence-error.ts";

const testUrl = process.env.AMBER_TEST_POSTGRES_URL;
test("dispatcher retains initial and no-new SEC sources while avoiding pre-maturity downloads", { skip: !testUrl }, async (t) => {
  const url = new URL(testUrl!);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  const admin = new Client({ connectionString: url.href });
  await admin.connect();
  const database = `amber_sec_e2e_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`create database ${database}`);
  url.pathname = `/${database}`;
  const priorUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url.href;
  t.after(async () => {
    if (priorUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = priorUrl;
    try { await admin.query(`drop database ${database}`); } finally { await admin.end(); }
  });
  const setup = new Client({ connectionString: url.href });
  await setup.connect();
  try {
  for (const name of ["0023_valuation_research_source_objects.sql", "0032_valuation_research_split_snapshots.sql", "0033_valuation_research_public_checkpoints.sql",
      "0035_valuation_research_sec_attempts.sql"]) await setup.query(readFileSync(`drizzle/${name}`, "utf8"));
  } finally { await setup.end(); }
  let now = Date.parse("2027-01-05T15:00:00Z");
  t.mock.method(Date, "now", () => now);
  const root = mkdtempSync(join(tmpdir(), "amber-sec-dispatch-e2e-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixture = makePublicSecFixture(root);
  const captureSha = "d".repeat(64);
  let downloads = 0, captureQueries = 0;
  const ops = { schedule: fixture.schedule, publicQuarters: async () => ["2026q4"],
    head: async (quarter: string) => { captureQueries++; return quarter === "2026q4"
      ? { sequence: 1, kind: "entry" as const, parentSha256: "c".repeat(64), sha256: captureSha } : null; },
    restore: async (destination: string, quarter: string) => {
      const path = publicHoldingCohortPath(destination, quarter);
      cpSync(fixture.archive, path, { recursive: true });
      return { status: "restored" as const, quarter, path, sha256: captureSha };
    },
    download: async (path: string) => { downloads++; const bytes = fixture.sourceFiles.get(path); assert.ok(bytes, path); return bytes; },
  };
  const early = await dispatchHostedPublicSec({ ...ops, now });
  assert.equal(early.status, "waiting-for-public-sec-work");
  assert.equal(downloads, 0);
  assert.equal(captureQueries, 0);
  assert.deepEqual(await listHostedSecAttempts(), []);

  now = Date.parse("2028-01-15T15:00:00Z");
  const first = await dispatchHostedPublicSec({ ...ops, now });
  assert.equal(first.status, "checkpoint-appended");
  assert.equal(first.quarter, "2026q4");
  assert.equal(first.horizon, 1);
  const series = await listHostedPublicCheckpointSeries("2026q4");
  assert.equal(series.length, 1);
  const restored = join(root, "restored-checkpoint");
  const checkpoint = await restoreHostedPublicCheckpoints("2026q4", restored, fixture.entryHash, 1,
    fixture.formation, fixture.schedule, scorePublicCheckpointReplay);
  assert.equal(checkpoint.status, "restored");
  const receipt = JSON.parse(readFileSync(join(restored, "checkpoints", fixture.entryHash, "1", "after-root.json"), "utf8"));
  assert.equal(receipt.result.rows[0].actual.reported.revenue, 135);

  now = Date.parse("2028-01-16T16:00:00Z");
  const second = await dispatchHostedPublicSec({ ...ops, now });
  assert.equal(second.status, "no-new-comparable-public-filings");
  assert.equal((await listHostedPublicCheckpointSeries("2026q4"))[0].evidenceSha256, series[0].evidenceSha256);
  const attempts = await listHostedSecAttempts();
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts.map(({ finish }) => finish?.status), ["checkpoint-appended", "no-new-comparable-public-filings"]);
  for (const { start, finish } of attempts) {
    assert.deepEqual(start.issuerIds, [fixture.issuer]);
    assert.ok(finish?.observationSha256);
    const retained = await loadHostedSecAttemptSources(start.attemptId);
    assert.ok(retained?.observationBytes);
    assert.equal(sha256(retained.observationBytes), finish.observationSha256);
    for (const bytes of fixture.sourceFiles.values()) assert.deepEqual(retained.sources.get(sha256(bytes)), bytes);
  }
  assert.equal(downloads, fixture.sourceFiles.size * 2);

  // More facts would produce a revision, but the captured entry changes while
  // the first SEC response is being fetched. The attempt must retain its
  // original observation and sources without publishing that stale revision.
  now = Date.parse("2028-01-17T17:00:00Z");
  const factsPath = `/api/xbrl/companyfacts/CIK${fixture.issuer}.json`;
  const enhanced = JSON.parse(fixture.sourceFiles.get(factsPath)!.toString("utf8"));
  const tags = enhanced.facts["us-gaap"];
  for (const [tag, unit, values] of [
    ["NetCashProvidedByUsedInOperatingActivities", "USD", [30, 28, 20]],
    ["PaymentsToAcquirePropertyPlantAndEquipment", "USD", [7, 6, 5]],
    ["ShareBasedCompensation", "USD", [3, 2, 2]],
    ["WeightedAverageNumberOfDilutedSharesOutstanding", "shares", [10, 10, 10]],
  ] as const) {
    tags[tag] = { units: { [unit]: tags.Revenues.units.USD.map((row: object, index: number) =>
      ({ ...row, val: values[index] * 1e6 })) } };
  }
  fixture.sourceFiles.set(factsPath, Buffer.from(JSON.stringify(enhanced)));
  let captureAdvanced = false, raceDownloads = 0;
  const advancedSha = "e".repeat(64);
  await assert.rejects(dispatchHostedPublicSec({ ...ops, now,
    head: async (quarter: string) => quarter === "2026q4"
      ? { sequence: captureAdvanced ? 2 : 1, kind: "entry" as const, parentSha256: "c".repeat(64),
        sha256: captureAdvanced ? advancedSha : captureSha } : null,
    download: async (path: string) => {
      raceDownloads++;
      captureAdvanced = true;
      const bytes = fixture.sourceFiles.get(path);
      assert.ok(bytes, path);
      return bytes;
    },
  }), /capture changed during SEC collection/);
  assert.equal(raceDownloads, fixture.sourceFiles.size);
  assert.equal((await listHostedPublicCheckpointSeries("2026q4"))[0].evidenceSha256, series[0].evidenceSha256);
  const afterRace = await listHostedSecAttempts();
  assert.equal(afterRace.length, 3);
  const failed = afterRace.find(({ finish }) => finish?.status === "failed");
  assert.ok(failed?.finish?.observationSha256);
  assert.equal(failed.finish.checkpointEvidenceSha256, null);
  const failedSources = await loadHostedSecAttemptSources(failed.start.attemptId);
  assert.ok(failedSources?.observationBytes);
  const failedObservation = JSON.parse(failedSources.observationBytes.toString("utf8"));
  assert.equal(failedObservation.issuers[0].detail, undefined);
  for (const bytes of fixture.sourceFiles.values()) assert.deepEqual(failedSources.sources.get(sha256(bytes)), bytes);

  // A corrupt later cohort must not block a verified older cohort.
  now = Date.parse("2028-04-17T17:00:00Z");
  const corruptHead = { sequence: 1, kind: "entry" as const, parentSha256: "f".repeat(64), sha256: "a".repeat(64) };
  const withCorruptCohort = { ...ops, now, publicQuarters: async () => ["2026q4", "2027q1"],
    head: async (quarter: string) => quarter === "2027q1" ? corruptHead : ops.head(quarter),
    restore: async (destination: string, quarter: string) => {
      if (quarter === "2027q1") throw new InvalidStoredResearchEvidence("Synthetic corrupt capture");
      return ops.restore(destination, quarter);
    } };
  const recovered = await dispatchHostedPublicSec(withCorruptCohort);
  assert.equal(recovered.status, "checkpoint-appended");
  assert.equal(recovered.quarter, "2026q4");
  assert.deepEqual(recovered.cohortIssues, [{ quarter: "2027q1", issue: "invalid-capture" }]);
  assert.equal((await listHostedPublicCheckpointSeries("2027q1")).length, 0);

  const unavailable = Object.assign(new Error("database unavailable"), { code: "ECONNREFUSED" });
  await assert.rejects(dispatchHostedPublicSec({ ...withCorruptCohort, restore: async (destination, quarter) => {
    if (quarter === "2027q1") throw unavailable;
    return ops.restore(destination, quarter);
  } }), (error: unknown) => error === unavailable);

  const ticker = fixture.formation.forecasts[0].ticker;
  const eventDate = "2027-03-03";
  const rawSplit = Buffer.from(`act_symbol,ex_date,to_factor,for_factor\n${ticker},${eventDate},2,1\n`);
  const revision = "a".repeat(32);
  await saveHostedMarketSplitSnapshot({
    schemaVersion: 1, revision, observedAt: new Date(now).toISOString(),
    source: `https://www.dolthub.com/csv/post-no-preference/stocks/${revision}/split`,
    csvSha256: sha256(rawSplit), rows: 1, basisSignals: 1, latestEffectiveDate: eventDate,
  }, rawSplit);
  const market = await latestHostedMarketSplitSnapshot(now);
  const queue = await hostedPublicSplitReview("2026q4", 1, now, market, fixture.entryHash, ops);
  assert.equal(queue.status, "split-review");
  assert.equal(queue.counts.rows, 1);
  assert.equal(queue.counts.withMarketSignals, 1);
  const target = queue.rows[0];
  assert.equal(target.issuerId, fixture.issuer);
  assert.equal(target.shareWithholding, "missing-aligned-diluted-shares");
  assert.equal(target.marketSignals[0].newPerOld, 2);
  const proof = Buffer.from("Reviewed synthetic exchange notice confirming the exact class and split window.");
  const proofName = "fixture-reviewed-class.txt";
  const batchPath = join(root, "reviewed-splits.json");
  const proofUrl = `https://www.sec.gov/Archives/edgar/data/${Number(fixture.issuer)}/synthetic/fixture.htm`;
  const reviewedRow = { securityId: target.securityId, issuerId: target.issuerId, accession: target.accession,
    from: target.from, through: target.through, changes: [{ date: eventDate, newPerOld: 2, source: proofUrl }] };
  const batch = {
    schemaVersion: 1, quarter: "public-shadow-2026q4", horizon: 1, observedAt: new Date(now).toISOString(),
    basedOnEvidenceSha256: queue.basedOnEvidenceSha256, source: "Reviewed exchange class and split window",
    supportingFiles: [{ name: proofName, sha256: sha256(proof) }],
    rows: [reviewedRow],
  };
  writeFileSync(batchPath, JSON.stringify(batch));
  writeFileSync(join(root, proofName), "Altered review source.");
  await assert.rejects(reconcileHostedPublicSplits("2026q4", fixture.entryHash, batchPath, false, ops), /Market attachment changed/);
  writeFileSync(join(root, proofName), proof);
  await assert.rejects(reconcileHostedPublicSplits("2026q4", fixture.entryHash, batchPath, true, ops), /pinned class-level review/);
  function approveSplit(row: typeof reviewedRow) {
    const review = Buffer.from(JSON.stringify({ schemaVersion: 1, mode: "reviewed-class-split-window",
      reviewedAt: batch.observedAt, complete: true, ...row,
      authority: [{ sha256: sha256(proof), url: proofUrl, publisher: "sec", coverage: "both" }] }));
    const reviewName = "fixture-review.json";
    writeFileSync(join(root, reviewName), review);
    writeFileSync(batchPath, JSON.stringify({ ...batch,
      supportingFiles: [...batch.supportingFiles, { name: reviewName, sha256: sha256(review) }],
      rows: [{ ...row, reviewSha256: sha256(review) }] }));
  }
  approveSplit({ ...reviewedRow, changes: [] });
  await assert.rejects(reconcileHostedPublicSplits("2026q4", fixture.entryHash, batchPath, true, ops), /market signal unexplained/);
  approveSplit(reviewedRow);
  const verified = await reconcileHostedPublicSplits("2026q4", fixture.entryHash, batchPath, false, ops);
  assert.equal(verified.status, "verified");
  assert.equal(verified.reconciled, 1);
  assert.equal((await listHostedPublicCheckpointSeries("2026q4"))[0].evidenceSha256, queue.basedOnEvidenceSha256);
  const published = await reconcileHostedPublicSplits("2026q4", fixture.entryHash, batchPath, true, ops);
  assert.equal(published.status, "stored");
  assert.equal(published.evidenceSha256, verified.evidenceSha256);
  assert.equal((await listHostedPublicCheckpointSeries("2026q4"))[0].evidenceSha256, published.evidenceSha256);
  const repeated = await reconcileHostedPublicSplits("2026q4", fixture.entryHash, batchPath, true, ops);
  assert.equal(repeated.status, "unchanged");
  assert.equal(repeated.evidenceSha256, published.evidenceSha256);
  assert.equal((await hostedPublicSplitReview("2026q4", 1, now, market, fixture.entryHash, ops)).rows.length, 0);
});
