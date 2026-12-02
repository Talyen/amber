import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "pg";
import { makePublicSecFixture } from "./helpers/public-sec-fixture.ts";
import { reconstructBenchmarkWindows, type BenchmarkInputs } from "../scripts/valuation-research-benchmark-track.ts";
import { encode, sha256 } from "../scripts/valuation-research-engine-archive.ts";
import { publicHoldingCohortPath } from "../scripts/valuation-research-holding-collection.ts";
import { hostedPublicBenchmarkCheckpoint } from "../scripts/valuation-research-hosted-public-benchmark.ts";
import { dispatchHostedPublicBenchmark, hasPublishedHostedBenchmark, verifyHostedPublicBenchmark } from "../scripts/valuation-research-hosted-public-benchmark-dispatch.ts";
import { hasHostedBenchmarkWindow } from "../scripts/valuation-research-hosted-benchmark-marker.ts";
import { scorePublicCheckpointReplay } from "../scripts/valuation-research-public-checkpoint-replay.ts";
import { listHostedPublicCheckpointSeries, restoreHostedPublicCheckpoints, saveHostedPublicCheckpoint } from "../scripts/valuation-research-public-checkpoint-store.ts";

const testUrl = process.env.AMBER_TEST_POSTGRES_URL;
test("hosted benchmark checkpoint preserves an existing filing revision and replays its original sources", { skip: !testUrl }, async (t) => {
  const url = new URL(testUrl!);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  const admin = new Client({ connectionString: url.href });
  await admin.connect();
  const database = `amber_public_benchmark_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`create database ${database}`);
  url.pathname = `/${database}`;
  const previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url.href;
  t.after(async () => {
    if (previousUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previousUrl;
    try { await admin.query(`drop database ${database}`); } finally { await admin.end(); }
  });
  const db = new Client({ connectionString: url.href });
  await db.connect();
  try {
    for (const name of ["0023_valuation_research_source_objects.sql", "0026_valuation_research_hosted_preparations.sql",
      "0027_valuation_research_public_capture.sql", "0028_valuation_research_monthly_backups.sql",
      "0033_valuation_research_public_checkpoints.sql", "0038_valuation_research_regular_preparations.sql"]) {
      await db.query(readFileSync(`drizzle/${name}`, "utf8"));
    }
  } finally { await db.end(); }
  assert.equal((await verifyHostedPublicBenchmark()).status, "verified");
  assert.deepEqual(await listHostedPublicCheckpointSeries("2026q4"), []);
  let now = Date.parse("2030-01-15T15:00:00Z");
  t.mock.method(Date, "now", () => now);
  const root = mkdtempSync(join(tmpdir(), "amber-public-benchmark-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixture = makePublicSecFixture(root, { benchmarks: true, calendarThrough: "2030-02-28" });
  const { formation, entryHash, schedule } = fixture;
  const objectDir = join(fixture.archive, "checkpoints", "objects");
  const folder = join(fixture.archive, "checkpoints", entryHash, "3");
  mkdirSync(objectDir, { recursive: true });
  mkdirSync(folder, { recursive: true });
  const retainRaw = (bytes: Buffer) => {
    const hash = sha256(bytes), path = join(objectDir, hash);
    if (!exists(path)) writeFileSync(path, bytes, { flag: "wx" });
    else assert.deepEqual(readFileSync(path), bytes);
    return hash;
  };
  const observedAt = "2030-01-14T15:00:00.000Z";
  const original = { schemaVersion: 1 as const, quarter: formation.quarter.id, horizon: 3 as const, observedAt,
    decisionManifestSha256: formation.decisionManifestSha256, entrySha256: entryHash, rows: [], benchmarks: [],
    sources: { fundamentals: { source: "Original SEC evidence", vintage: "first reported" } } };
  const originalBytes = Buffer.from(encode(original)), originalHash = retainRaw(originalBytes);
  retainRaw(schedule.calendarBytes);
  const scored = scorePublicCheckpointReplay({ ...formation, calendar: schedule.calendar, evidence: original,
    directory: root, now, retainRaw });
  const receipt = { schemaVersion: 1, quarter: formation.quarter.id, decisionManifestSha256: formation.decisionManifestSha256,
    entrySha256: entryHash, evidenceSha256: originalHash, recordedAt: new Date(now).toISOString(),
    calendarSha256: schedule.calendarSha256, scorerSha256: "a".repeat(64), runtime: process.version, result: scored };
  writeFileSync(join(folder, "after-root.json"), encode(receipt));
  await saveHostedPublicCheckpoint("2026q4", fixture.archive, entryHash, 3, formation, schedule, originalHash, scorePublicCheckpointReplay);

  const captureHash = "d".repeat(64);
  let packages = 0, advanceCapture = false, corrupt = false;
  const operations = {
    schedule,
    head: async () => ({ sequence: 1, kind: "entry" as const, parentSha256: "c".repeat(64),
      sha256: advanceCapture ? "e".repeat(64) : captureHash }),
    restore: async (destination: string, quarter: string) => {
      const path = publicHoldingCohortPath(destination, quarter);
      cpSync(fixture.archive, path, { recursive: true });
      // Only the hosted store can restore prior checkpoint evidence.
      rmSync(join(path, "checkpoints"), { recursive: true, force: true });
      return { status: "restored" as const, quarter, path, sha256: captureHash };
    },
    packageWindow: async (calendar: typeof schedule.calendar, from: string, through: string, output: string, clock: number) => {
      packages++;
      mkdirSync(output);
      const add = (body: unknown) => {
        const bytes = Buffer.from(encode(body)), hash = sha256(bytes), name = `benchmark-${hash}`;
        writeFileSync(join(output, name), bytes);
        return { name, sha256: hash };
      };
      const dates = calendar.sessionsBetween(from, through);
      const inputs = ["IJR", "MDY", "SPY"].map((id) => {
        const source = add({ source: id });
        const benchmark: BenchmarkInputs = { schemaVersion: 1, id, currency: "USD", closeBasis: "nominal-regular-session-close",
          cashBasis: "post-split-share", closeSource: "synthetic closes", actionSource: "synthetic distributions",
          closeSourceSha256s: [source.sha256], actionSourceSha256s: [source.sha256], actionCoverage: { from, through },
          closes: dates.map(({ date }) => ({ session: date, close: 100 })), actions: [] };
        return { benchmark, pin: add(benchmark), source };
      });
      const originalSources = new Set(inputs.map(({ source }) => source.sha256));
      const coverage = inputs.map(({ benchmark }) =>
        reconstructBenchmarkWindows([benchmark], calendar, from, through, clock, originalSources).coverage);
      const supportingFiles = inputs.flatMap(({ pin, source }) => [pin, source]);
      const packageBytes = Buffer.from(encode({ schemaVersion: 1, from, through,
        collections: [{ month: "2030-01", collectionSha256: "a".repeat(64) }], coverage,
        benchmarkInputs: inputs.map(({ pin }) => pin), supportingFiles }));
      const provenance = { schemaVersion: 1, from, through, packageSha256: sha256(packageBytes),
        archives: [{ month: "2030-01", selectionSha256: "b".repeat(64), sha256: "c".repeat(64) }] };
      writeFileSync(join(output, "benchmark-package.json"), packageBytes);
      writeFileSync(join(output, "hosted-benchmark-window.json"), encode(provenance));
      if (corrupt) writeFileSync(join(output, inputs[0].source.name), "altered");
      return { ...provenance, coverage };
    },
  };
  now = Date.parse("2027-01-05T15:00:00Z");
  await assert.rejects(hostedPublicBenchmarkCheckpoint("2026q4", 3, "verify", operations), /not matured/);
  assert.equal(packages, 0);
  now = Date.parse("2030-02-02T15:00:00Z");
  const verified = await hostedPublicBenchmarkCheckpoint("2026q4", 3, "verify", operations);
  assert.equal(verified.status, "verified");
  assert.equal((await listHostedPublicCheckpointSeries("2026q4"))[0].evidenceSha256, originalHash);
  corrupt = true;
  await assert.rejects(hostedPublicBenchmarkCheckpoint("2026q4", 3, "publish", operations), /missing or changed/);
  corrupt = false;
  let calls = 0;
  await assert.rejects(hostedPublicBenchmarkCheckpoint("2026q4", 3, "publish", {
    ...operations,
    head: async () => { calls++; if (calls === 2) advanceCapture = true; return operations.head(); },
  }), /capture changed/);
  advanceCapture = false;
  assert.equal((await listHostedPublicCheckpointSeries("2026q4"))[0].evidenceSha256, originalHash);
  const published = await Promise.all([
    hostedPublicBenchmarkCheckpoint("2026q4", 3, "publish", operations),
    hostedPublicBenchmarkCheckpoint("2026q4", 3, "publish", operations),
  ]);
  assert.deepEqual(published.map(({ status }) => status).sort(), ["already-stored", "stored"]);
  assert.equal(published[0].evidenceSha256, published[1].evidenceSha256);
  const restored = join(root, "restored");
  const replay = await restoreHostedPublicCheckpoints("2026q4", restored, entryHash, 3, formation, schedule, scorePublicCheckpointReplay);
  assert.equal(replay.status, "restored");
  if (replay.status !== "restored") throw new Error("Expected a restored checkpoint.");
  assert.equal(replay.revisions, 2);
  const latest = JSON.parse(readFileSync(join(restored, "checkpoints", entryHash, "3", `after-${originalHash}.json`), "utf8"));
  const evidence = JSON.parse(readFileSync(join(restored, "checkpoints", "objects", latest.evidenceSha256), "utf8"));
  assert.deepEqual(evidence.sources.fundamentals, original.sources.fundamentals);
  assert.deepEqual(evidence.rows, []);
  assert.equal(evidence.supersedes.sha256, originalHash);
  assert.equal(latest.result.rows[0].fromExecution.status, "unresolved");
  assert.equal((await hostedPublicBenchmarkCheckpoint("2026q4", 3, "publish", operations)).status, "unchanged");
  const due = { quarter: "2026q4", horizon: 3 as const, from: "2026-12-31", through: "2030-01-04",
    closeAt: "2030-01-04T21:00:00.000Z" };
  const expected = { captureSha256: captureHash, from: due.from, through: due.through };
  assert.equal(hasHostedBenchmarkWindow(evidence, latest.result, expected), true);
  assert.equal(hasHostedBenchmarkWindow({ ...evidence, benchmarkInputs: [] }, latest.result, expected), false);
  assert.equal(hasHostedBenchmarkWindow(evidence, { benchmarkReconstruction: [] }, expected), false);
  assert.equal(await hasPublishedHostedBenchmark(due, await operations.head()), true);
  assert.equal(await hasPublishedHostedBenchmark(due, { ...await operations.head(), sha256: "f".repeat(64) }), false);
  const restoredObjects = join(restored, "checkpoints", "objects");
  const findRetainedRaw = (hash: string) => readFileSync(join(restoredObjects, hash));
  const retainRestored = (bytes: Buffer) => {
    const hash = sha256(bytes), path = join(restoredObjects, hash);
    if (!exists(path)) writeFileSync(path, bytes, { flag: "wx" });
    else assert.deepEqual(readFileSync(path), bytes);
    return hash;
  };
  const later = { ...evidence, observedAt: new Date(now).toISOString(),
    supersedes: { sha256: latest.evidenceSha256, reason: "Append later filing evidence." },
    sources: { ...evidence.sources, fundamentals: { ...evidence.sources.fundamentals, vintage: "later filing" } } };
  const laterHash = retainRestored(Buffer.from(encode(later)));
  const laterResult = scorePublicCheckpointReplay({ ...formation, calendar: schedule.calendar, evidence: later,
    directory: root, now, prior: latest, retainRaw: retainRestored, findRetainedRaw });
  const laterReceipt = { ...latest, evidenceSha256: laterHash, recordedAt: new Date(now).toISOString(),
    supersedes: later.supersedes, result: laterResult };
  writeFileSync(join(restored, "checkpoints", entryHash, "3", `after-${latest.evidenceSha256}.json`), encode(laterReceipt));
  await saveHostedPublicCheckpoint("2026q4", restored, entryHash, 3, formation, schedule, laterHash, scorePublicCheckpointReplay);
  assert.equal(await hasPublishedHostedBenchmark(due, await operations.head()), true);
  const current = await dispatchHostedPublicBenchmark({ schedule, now, publicQuarters: async () => ["2026q4"], head: operations.head,
    backups: async () => { throw new Error("Current benchmark should not read monthly sources."); },
    publish: async () => { throw new Error("Current benchmark should not be republished."); } });
  assert.equal(current.status, "benchmark-checkpoints-current");
});

function exists(path: string) {
  try { readFileSync(path); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
