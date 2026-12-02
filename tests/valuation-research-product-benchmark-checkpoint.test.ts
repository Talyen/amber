import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { Client } from "pg";
import { packResearchArchive, persistResearchStage } from "../scripts/valuation-research-archive-store.ts";
import { reconstructBenchmarkWindows, type BenchmarkInputs } from "../scripts/valuation-research-benchmark-track.ts";
import { scoreProspectiveCheckpoint, type CheckpointReceipt } from "../scripts/valuation-research-checkpoint.ts";
import { encode, sha256 } from "../scripts/valuation-research-engine-archive.ts";
import { prospectiveQuarter, readProspectiveCalendar } from "../scripts/valuation-research-prospective-clock.ts";
import { productBenchmarkCheckpoint } from "../scripts/valuation-research-prospective.ts";
import { ResearchCalendar } from "../scripts/valuation-research-time.ts";

const testUrl = process.env.AMBER_TEST_POSTGRES_URL;
const fixture = JSON.parse(gunzipSync(readFileSync("tests/fixtures/public-checkpoint-replay-3.json.gz")).toString("utf8"));
const calendar = new ResearchCalendar(fixture.calendar.sessions, fixture.calendar.from, fixture.calendar.through);
const quarter = prospectiveQuarter(readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8"))), "2026q4");

test("product benchmark verification preserves a prior wealth checkpoint and publication is idempotent", { skip: !testUrl }, async (t) => {
  let now = fixture.input.now;
  t.mock.method(Date, "now", () => now);
  const url = new URL(testUrl!);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  const admin = new Client({ connectionString: url.href });
  await admin.connect();
  const database = `amber_browser_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`create database ${database}`);
  url.pathname = `/${database}`;
  const db = new Client({ connectionString: url.href });
  await db.connect();
  const priorDatabaseUrl = process.env.DATABASE_URL;
  const priorBrowserUrl = process.env.AMBER_BROWSER_TEST_DATABASE_URL;
  const priorFetch = globalThis.fetch;
  process.env.DATABASE_URL = url.href;
  process.env.AMBER_BROWSER_TEST_DATABASE_URL = url.href;
  t.after(async () => {
    globalThis.fetch = priorFetch;
    if (priorDatabaseUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = priorDatabaseUrl;
    if (priorBrowserUrl === undefined) delete process.env.AMBER_BROWSER_TEST_DATABASE_URL; else process.env.AMBER_BROWSER_TEST_DATABASE_URL = priorBrowserUrl;
    await db.end();
    try { await admin.query(`drop database ${database}`); } finally { await admin.end(); }
  });
  await import(new URL("./browser/postgres-preload.mjs", import.meta.url).href);
  for (const file of ["0020_valuation_research_archives.sql", "0021_valuation_research_checkpoint_stages.sql",
    "0023_valuation_research_source_objects.sql", "0025_valuation_research_close_preparation.sql",
    "0037_valuation_research_product_entries.sql"]) await db.query(readFileSync(`drizzle/${file}`, "utf8"));

  const root = mkdtempSync(join(tmpdir(), "amber-product-benchmark-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folders = { store: join(root, "objects"), ledger: join(root, "ledger") };
  mkdirSync(join(folders.store, "objects"), { recursive: true });
  mkdirSync(join(folders.ledger, quarter.id, "checkpoints"), { recursive: true });
  const keep = (bytes: Buffer) => {
    const hash = sha256(bytes);
    writeFileSync(join(folders.store, "objects", hash), bytes);
    return hash;
  };
  const archivedObjects = new Map<string, Buffer>();
  for (const [hash, raw] of Object.entries(fixture.objects)) {
    const bytes = Buffer.from(raw as string, "base64");
    assert.equal(keep(bytes), hash);
    archivedObjects.set(hash, bytes);
  }
  const unused = keep(Buffer.from("frozen formation source"));
  const forecasts = Buffer.from(fixture.input.forecasts.map(encode).join(""));
  const portfolios = Buffer.from(encode(fixture.input.portfolios));
  const decision = Buffer.from(encode({ schemaVersion: 1, mode: "prospective", quarter,
    frozenAt: "2026-12-31T22:00:00.000Z", rosterSize: fixture.input.forecasts.length,
    artifacts: { forecasts: sha256(forecasts), portfolios: sha256(portfolios) },
    preparedSha256: unused, quotesSha256: unused, modelInputsSha256: unused }));
  const decisionSha = sha256(decision);
  const entry = Buffer.from(encode({ schemaVersion: 1, quarter: quarter.id, recordedAt: "2027-01-04T21:30:00.000Z",
    decisionManifestSha256: decisionSha, quoteEvidenceSha256: unused, unfilledEvidenceSha256: null, rows: fixture.input.entries }));
  const entrySha = sha256(entry);
  for (const [name, bytes] of [["manifest.json", decision], ["forecasts.jsonl", forecasts],
    ["portfolios.json", portfolios], ["entry.json", entry]] as const) writeFileSync(join(folders.ledger, quarter.id, name), bytes);
  for (const stage of ["decision", "entry"] as const) {
    const payload = packResearchArchive(folders, quarter.id, stage);
    await db.query("insert into valuation_research_archives (cohort_key,stage,payload_sha256,payload_base64) values ($1,$2,$3,$4)",
      [quarter.id, stage, sha256(payload), payload.toString("base64")]);
  }

  const evidence = { ...fixture.input.evidence, decisionManifestSha256: decisionSha, entrySha256: entrySha, benchmarks: [] };
  const evidenceBytes = Buffer.from(encode(evidence));
  const evidenceSha = keep(evidenceBytes);
  const findRetainedRaw = (hash: string) => { const bytes = archivedObjects.get(hash); assert.ok(bytes); return bytes; };
  const score = scoreProspectiveCheckpoint({ ...fixture.input, quarter, calendar, decisionManifestSha256: decisionSha,
    entrySha256: entrySha, evidence, directory: root, retainRaw: sha256, findRetainedRaw });
  const receipt: CheckpointReceipt = { schemaVersion: 1, quarter: quarter.id, decisionManifestSha256: decisionSha, entrySha256: entrySha,
    evidenceSha256: evidenceSha, recordedAt: new Date(fixture.input.now).toISOString(), calendarSha256: "f".repeat(64),
    scorerSha256: "e".repeat(64), runtime: process.version, sourceObjectSha256s: [...archivedObjects.keys()], result: score };
  const stage = `checkpoint-3-${evidenceSha}` as const;
  writeFileSync(join(folders.ledger, quarter.id, "checkpoints", stage + ".json"), JSON.stringify(receipt, null, 2) + "\n");
  await persistResearchStage(folders, quarter.id, stage);

  const packageWindow = async (_calendar: ResearchCalendar, from: string, through: string, destination: string, now: number) => {
    mkdirSync(destination);
    const pins = new Map<string, { name: string; sha256: string }>();
    const add = (body: unknown) => {
      const bytes = Buffer.from(encode(body)), hash = sha256(bytes), name = `benchmark-${hash}`;
      pins.set(hash, { name, sha256: hash });
      writeFileSync(join(destination, name), bytes);
      return { name, sha256: hash };
    };
    const inputs: BenchmarkInputs[] = [];
    const benchmarkInputs = ["IJR", "MDY", "SPY"].map((id) => {
      const original = add({ source: id, captured: "synthetic" });
      const input: BenchmarkInputs = { schemaVersion: 1, id, currency: "USD",
        closeBasis: "nominal-regular-session-close", cashBasis: "post-split-share", closeSource: "closes",
        actionSource: "distributions", closeSourceSha256s: [original.sha256], actionSourceSha256s: [original.sha256],
        actionCoverage: { from, through }, closes: calendar.sessionsBetween(from, through).map(({ date }, index) =>
          ({ session: date, close: 100 + index })), actions: [] };
      inputs.push(input);
      return add(input);
    });
    const original = new Set([...pins.keys()].filter((hash) => !benchmarkInputs.some((pin) => pin.sha256 === hash)));
    const coverage = inputs.map((input) => reconstructBenchmarkWindows([input], calendar, from, through, now, original).coverage);
    const packageBytes = Buffer.from(encode({ schemaVersion: 1, from, through,
      collections: [{ month: "2030-01", collectionSha256: "a".repeat(64) }],
      coverage, benchmarkInputs, supportingFiles: [...pins.values()] }));
    const archives = [{ month: "2030-01", selectionSha256: "b".repeat(64), sha256: "c".repeat(64) }];
    const provenance = { schemaVersion: 1, from, through, packageSha256: sha256(packageBytes), archives };
    writeFileSync(join(destination, "benchmark-package.json"), packageBytes);
    writeFileSync(join(destination, "hosted-benchmark-window.json"), encode(provenance));
    return { ...provenance, coverage };
  };
  const options = { calendar, packageWindow };
  const readStages = async () => (await db.query<{ stage: string }>(
    "select stage from valuation_research_archives where cohort_key=$1 and stage like 'checkpoint-%' order by stage", [quarter.id])).rows;
  now = Date.parse("2029-12-31T21:00:00Z");
  await assert.rejects(productBenchmarkCheckpoint(quarter.id, 3, true, options), /has not matured/);
  assert.equal((await readStages()).length, 1);
  now = fixture.input.now;
  const alteredPackage: typeof packageWindow = async (...args) => {
    const result = await packageWindow(...args);
    const packageReceipt = JSON.parse(readFileSync(join(args[3], "benchmark-package.json"), "utf8"));
    writeFileSync(join(args[3], packageReceipt.supportingFiles[0].name), "modified");
    return result;
  };
  await assert.rejects(productBenchmarkCheckpoint(quarter.id, 3, true, { calendar, packageWindow: alteredPackage }), /missing or changed/);
  assert.equal((await readStages()).length, 1);
  const verified = await productBenchmarkCheckpoint(quarter.id, 3, false, options);
  assert.equal(verified.status, "benchmark-checkpoint-verified");
  assert.equal((await readStages()).length, 1);
  const published = await productBenchmarkCheckpoint(quarter.id, 3, true, options);
  assert.equal(published.status, "benchmark-checkpoint-published");
  assert.equal((await readStages()).length, 2);
  const current = await productBenchmarkCheckpoint(quarter.id, 3, true, options);
  assert.equal(current.status, "benchmark-checkpoint-current");
  const { rows } = await db.query<{ payload_base64: string; payload_sha256: string }>(
    "select payload_base64,payload_sha256 from valuation_research_archives where cohort_key=$1 and stage=$2", [quarter.id, published.stage]);
  const packed = Buffer.from(rows[0].payload_base64, "base64");
  assert.equal(sha256(packed), rows[0].payload_sha256);
  const archive = JSON.parse(gunzipSync(packed).toString("utf8"));
  const archivedReceipt = JSON.parse(Buffer.from(archive.files.find((file: { path: string }) =>
    file.path.endsWith(published.stage + ".json")).payload, "base64").toString("utf8")) as CheckpointReceipt;
  const savedEvidence = JSON.parse(Buffer.from(archive.files.find((file: { path: string }) =>
    file.path === `objects/${archivedReceipt.evidenceSha256}`).payload, "base64").toString("utf8"));
  assert.equal(archivedReceipt.supersedes?.sha256, evidenceSha);
  assert.deepEqual(savedEvidence.rows, evidence.rows);
  assert.equal(savedEvidence.sources.wealth.supportingFiles.find((pin: { name: string }) =>
    pin.name === "market-source.csv").sha256, evidence.sources.wealth.supportingFiles[0].sha256);
  assert.equal(archivedReceipt.result.rows.find(({ securityId }) => securityId === "parent")?.fromExecution?.status, "observed");
  assert.equal(archivedReceipt.result.rows.find(({ securityId }) => securityId === "cash")?.fromExecution?.status, "unresolved");
  assert.equal(archivedReceipt.result.portfolio?.["mid-shareholder-irr"].benchmarkCoverage.broadWeight, 1);
  assert.equal(archivedReceipt.result.portfolio?.["mid-shareholder-irr"].benchmarkCoverage.sizeWeight, 1);
});
