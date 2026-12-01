import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { Client } from "pg";
import { encode, sha256 } from "../scripts/valuation-research-engine-archive.ts";
import { readProspectiveCalendar } from "../scripts/valuation-research-prospective-clock.ts";
import { loadPublicShadowRegistration } from "../scripts/valuation-research-public-shadow-registration.ts";
import {
  listHostedPublicCaptureQuarters, loadPublicCaptureRecord, publicCaptureHead, savePublicCaptureRecord,
  verifyPublicCaptureAccess, withPublicCaptureLock,
  type PublicCaptureKind,
} from "../scripts/valuation-research-public-capture-store.ts";

type Manifest = Record<string, string>;
const calendarBytes = readFileSync("research/valuation/prospective-calendar.json");
const calendar = readProspectiveCalendar(JSON.parse(calendarBytes.toString("utf8")));
const registration = loadPublicShadowRegistration(calendar);

// Storage tests use small, self-consistent envelopes. The separate bundle tests
// exercise the filing, preparation, forecast and entry evidence in each tree.
function bundle(kind: PublicCaptureKind, baseline: Manifest, additions: Record<string, string>) {
  const manifest = { ...baseline };
  const blobs: Record<string, string> = {};
  for (const [path, content] of Object.entries(additions)) {
    const bytes = Buffer.from(content);
    const hash = sha256(bytes);
    manifest[path] = hash;
    if (!Object.values(baseline).includes(hash)) blobs[hash] = bytes.toString("base64");
  }
  const bytes = gzipSync(Buffer.from(encode({ schemaVersion: 1, kind, quarter: "2026q4",
    registrationSha256: sha256(registration.primaryBytes), calendarSha256: sha256(calendarBytes), baseline, manifest, blobs })));
  return { bytes, manifest };
}

const postgresUrl = process.env.AMBER_TEST_POSTGRES_URL;
test("public capture storage keeps one recoverable chain and releases advisory locks", {
  skip: !postgresUrl && "Set AMBER_TEST_POSTGRES_URL to a local Postgres server",
}, async () => {
  const server = new URL(postgresUrl!);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(server.hostname), "Use a local Postgres server.");
  const name = `amber_capture_${randomUUID().replaceAll("-", "")}`;
  const admin = new Client({ connectionString: server.href });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const previous = process.env.DATABASE_URL;
  server.pathname = `/${name}`;
  process.env.DATABASE_URL = server.href;
  const setup = new Client({ connectionString: server.href });
  try {
    await setup.connect();
    const migration = readFileSync(new URL("../drizzle/0027_valuation_research_public_capture.sql", import.meta.url), "utf8");
    await setup.query(migration);
    await setup.query(migration);
    await setup.end();
    await verifyPublicCaptureAccess();
    assert.equal(await publicCaptureHead("2026q4"), null);

    const first = bundle("decision-attempt", {}, { "decision/attempt.json": "first" });
    const root = await savePublicCaptureRecord("2026q4", "decision-attempt", null, first.bytes);
    assert.equal(root.sequence, 0);
    assert.equal((await savePublicCaptureRecord("2026q4", "decision-attempt", null, first.bytes)).status, "already-stored");
    assert.ok((await loadPublicCaptureRecord("2026q4", root.sha256))?.bytes.equals(first.bytes));

    const left = bundle("decision-attempt", first.manifest, { "decision/left.json": "left" });
    const right = bundle("decision-attempt", first.manifest, { "decision/right.json": "right" });
    const attempts = await Promise.allSettled([
      savePublicCaptureRecord("2026q4", "decision-attempt", root.sha256, left.bytes),
      savePublicCaptureRecord("2026q4", "decision-attempt", root.sha256, right.bytes),
    ]);
    assert.equal(attempts.filter(({ status }) => status === "fulfilled").length, 1);
    const winner = attempts.find((result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof savePublicCaptureRecord>>> =>
      result.status === "fulfilled")!.value;
    const winning = winner.sha256 === sha256(left.bytes) ? left : right;
    await assert.rejects(savePublicCaptureRecord("2026q4", "decision-attempt", winner.sha256, left.bytes),
      /parent is missing/);

    const forecast = "decision/steps/forecast/decision-forecast-ledger.json";
    const receipt = "decision/steps/forecast/decision-forecast-intake.json";
    const frozen = bundle("decision", winning.manifest, { [forecast]: "forecast", [receipt]: "receipt" });
    const decision = await savePublicCaptureRecord("2026q4", "decision", winner.sha256, frozen.bytes);
    assert.deepEqual(await listHostedPublicCaptureQuarters(), ["2026q4"]);
    assert.deepEqual(await listHostedPublicCaptureQuarters("entry"), []);
    const entered = bundle("entry", frozen.manifest, { "entry/price-attempts/attempt-a/entry.json": "entry" });
    await assert.rejects(savePublicCaptureRecord("2026q4", "entry", winner.sha256, entered.bytes), /parent is missing/);
    const entry = await savePublicCaptureRecord("2026q4", "entry", decision.sha256, entered.bytes);
    assert.deepEqual(await listHostedPublicCaptureQuarters("entry"), ["2026q4"]);
    assert.equal(entry.sequence, 3);
    assert.equal((await publicCaptureHead("2026q4"))?.sha256, entry.sha256);
    assert.equal((await savePublicCaptureRecord("2026q4", "decision", winner.sha256, frozen.bytes)).status, "already-stored");
    await assert.rejects(savePublicCaptureRecord("2026q4", "decision-attempt", entry.sha256, first.bytes), /parent is missing/);

    let release!: () => void;
    let enteredLock!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const ready = new Promise<void>((resolve) => { enteredLock = resolve; });
    const locked = withPublicCaptureLock("2026q4", async () => { enteredLock(); await held; return "done"; });
    await ready;
    assert.deepEqual(await withPublicCaptureLock("2026q4", async () => "duplicate"), { acquired: false });
    release();
    assert.deepEqual(await locked, { acquired: true, result: "done" });
    await assert.rejects(withPublicCaptureLock("2026q4", async () => { throw new Error("fixture"); }), /fixture/);
    assert.deepEqual(await withPublicCaptureLock("2026q4", async () => "released"), { acquired: true, result: "released" });
  } finally {
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
    await setup.end().catch(() => undefined);
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  }
});
