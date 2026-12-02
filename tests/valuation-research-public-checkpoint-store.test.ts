import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "pg";
import { encode, sha256 } from "../scripts/valuation-research-engine-archive.ts";
import { readProspectiveCalendar } from "../scripts/valuation-research-prospective-clock.ts";
import { listHostedPublicCheckpointSeries, loadHostedPublicCheckpointEntry, restoreHostedPublicCheckpoints,
  saveHostedPublicCheckpoint, type PublicCheckpointReplay } from "../scripts/valuation-research-public-checkpoint-store.ts";

const url = process.env.AMBER_TEST_POSTGRES_URL;
test("hosted public checkpoints retain source closures and immutable SEC and wealth revisions", { skip: !url }, async (t) => {
  const parsed = new URL(url!);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname));
  const admin = new Client({ connectionString: url });
  await admin.connect();
  const name = `amber_checkpoint_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`create database ${name}`);
  parsed.pathname = "/" + name;
  const isolatedUrl = parsed.href;
  t.after(async () => { try { await admin.query(`drop database ${name}`); } finally { await admin.end(); } });
  const previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = isolatedUrl;
  t.after(() => { if (previousUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previousUrl; });
  t.mock.method(Date, "now", () => Date.parse("2030-01-06T21:00:00Z"));
  const directory = mkdtempSync(join(tmpdir(), "amber-public-checkpoint-store-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const connection = new Client({ connectionString: isolatedUrl });
  await connection.connect();
  try {
    const migration = readFileSync("drizzle/0033_valuation_research_public_checkpoints.sql", "utf8");
    await connection.query(readFileSync("drizzle/0023_valuation_research_source_objects.sql", "utf8"));
    await connection.query(migration);
    await connection.query(migration);
  } finally { await connection.end(); }
  const archive = join(directory, "archive");
  const entryBytes = Buffer.from("synthetic reconciled entry");
  const entryHash = sha256(entryBytes);
  const entryFolder = join(archive, "entry", "reconciled");
  mkdirSync(entryFolder, { recursive: true });
  writeFileSync(join(entryFolder, entryHash + ".json"), entryBytes);
  const sessions = new Set(["2026-12-31", "2027-01-04", "2029-12-31", "2030-01-04"]);
  const closed: string[] = [];
  for (let stamp = Date.parse("2026-12-31"); stamp <= Date.parse("2030-01-04"); stamp += 86_400_000) {
    const date = new Date(stamp), weekday = date.getUTCDay(), day = date.toISOString().slice(0, 10);
    if (weekday > 0 && weekday < 6 && !sessions.has(day)) closed.push(day);
  }
  const calendarSource = { schemaVersion: 1 as const, timezone: "America/New_York", from: "2026-12-31", through: "2030-01-04",
    sources: ["fixture"], closed, earlyCloses: [] };
  const calendar = readProspectiveCalendar(calendarSource), calendarBytes = Buffer.from(encode(calendarSource));
  const schedule = { calendar, calendarBytes, calendarSha256: sha256(calendarBytes) };
  const extendedSource = { ...calendarSource, through: "2030-01-05" }, extendedBytes = Buffer.from(encode(extendedSource));
  const extended = { calendar: readProspectiveCalendar(extendedSource), calendarBytes: extendedBytes, calendarSha256: sha256(extendedBytes) };
  const quarter = { id: "public-shadow-2026q4", decision: calendar.session("2026-12-31"), entry: calendar.session("2027-01-04") };
  const formation = { quarter, entrySha256: entryHash, decisionManifestSha256: sha256("decision"), forecasts: [], portfolios: {}, entries: [] };
  const dates = { decision: calendar.session("2029-12-31"), execution: calendar.session("2030-01-04") };
  const objects = join(archive, "checkpoints", "objects"), folder = join(archive, "checkpoints", entryHash, "3");
  mkdirSync(objects, { recursive: true });
  mkdirSync(folder, { recursive: true });
  const retain = (bytes: Buffer) => { const hash = sha256(bytes); writeFileSync(join(objects, hash), bytes); return hash; };
  retain(calendarBytes);
  const filing = Buffer.from("SEC filing response"), raw = Buffer.from("SEC original response"), wealth = Buffer.from("reviewed market evidence");
  retain(filing); retain(raw); retain(wealth);
  const observedAt = "2030-01-05T21:00:00.000Z";
  const observation = Buffer.from(encode({ quarter: quarter.id, horizon: 3, observedAt,
    issuers: [{ evidence: [{ name: "raw.json", sha256: sha256(raw) }] }], status: {} }));
  const observationHash = retain(observation);
  const evidence = { schemaVersion: 1, quarter: quarter.id, horizon: 3, observedAt, decisionManifestSha256: formation.decisionManifestSha256,
    entrySha256: entryHash, sources: { fundamentals: { source: "SEC", vintage: "fixture", supportingFiles: [{ name: "filing.json", sha256: sha256(filing) }] } },
    secCollection: { observedAt, issuerStatuses: {}, securitiesAdded: 0, observationSha256: observationHash }, benchmarks: [], rows: [] };
  const resultFor = (observedAt: string) => ({ horizon: 3, observedAt, dates, rows: [] });
  const scorer: PublicCheckpointReplay<typeof formation> = (input) => resultFor(input.evidence.observedAt);
  if (false) {
    const incomplete = { quarter, entrySha256: entryHash, decisionManifestSha256: formation.decisionManifestSha256 };
    // @ts-expect-error A scorer requiring forecasts and entries cannot accept an incomplete formation.
    const rejected: PublicCheckpointReplay<typeof incomplete> = scorer;
    void incomplete;
    void rejected;
  }
  const add = (value: typeof evidence & { supersedes?: { sha256: string; reason: string } }) => {
    const hash = retain(Buffer.from(JSON.stringify(value)));
    const receipt = { schemaVersion: 1, quarter: quarter.id, decisionManifestSha256: formation.decisionManifestSha256,
      entrySha256: entryHash, evidenceSha256: hash, calendarSha256: schedule.calendarSha256, scorerSha256: sha256("fixture scorer"),
      runtime: "fixture", recordedAt: "2030-01-06T21:00:00.000Z", ...(value.supersedes ? { supersedes: value.supersedes } : {}),
      result: resultFor(value.observedAt) };
    writeFileSync(join(folder, `after-${value.supersedes?.sha256 ?? "root"}.json`), encode(receipt));
    return receipt;
  };
  const first = add(evidence);
  const secondEvidence = { ...evidence, observedAt: "2030-01-06T20:00:00.000Z", supersedes: { sha256: first.evidenceSha256, reason: "Add market evidence" },
    sources: { ...evidence.sources, wealth: { source: "review", vintage: "fixture", method: "raw-closes-with-reconciled-actions", usage: "synthetic",
      supportingFiles: [{ name: "market.csv", sha256: sha256(wealth) }] } } };
  const second = add(secondEvidence);
  await assert.rejects(saveHostedPublicCheckpoint("2026q4", archive, entryHash, 3, formation, schedule, first.evidenceSha256,
    undefined as unknown as PublicCheckpointReplay<typeof formation>), /requires scorer replay/);
  await assert.rejects(saveHostedPublicCheckpoint("2026q4", archive, entryHash, 3, formation, schedule, first.evidenceSha256,
    () => ({ invalid: true })), /does not replay/);
  await assert.rejects(saveHostedPublicCheckpoint("2026q4", archive, entryHash, 3, formation, schedule, second.evidenceSha256, scorer));
  assert.equal((await saveHostedPublicCheckpoint("2026q4", archive, entryHash, 3, formation, schedule, first.evidenceSha256, scorer)).status, "stored");
  assert.equal((await saveHostedPublicCheckpoint("2026q4", archive, entryHash, 3, formation, extended, first.evidenceSha256, scorer)).status, "already-stored");
  const secondPath = join(folder, `after-${first.evidenceSha256}.json`), secondBytes = readFileSync(secondPath);
  const lateAt = "2030-01-06T20:30:00.000Z";
  const lateObservation = Buffer.from(encode({ quarter: quarter.id, horizon: 3, observedAt: lateAt,
    issuers: [{ evidence: [{ name: "raw.json", sha256: sha256(raw) }] }], status: {} }));
  const lateEvidence = { ...secondEvidence, secCollection: { ...evidence.secCollection, observedAt: lateAt,
    observationSha256: retain(lateObservation) } };
  const lateSha = retain(Buffer.from(JSON.stringify(lateEvidence)));
  writeFileSync(secondPath, encode({ ...second, evidenceSha256: lateSha }));
  await assert.rejects(saveHostedPublicCheckpoint("2026q4", archive, entryHash, 3, formation, schedule, lateSha, scorer),
    /observation cannot postdate/);
  const lateResponse = { ...secondEvidence, rows: [{ securityId: "fixture", actuals: {
    filings: [], companyFacts: { name: "facts.json", sha256: sha256(raw) },
    originalSecResponses: { filings: [], companyFacts: { name: "facts.json", sha256: sha256(raw) }, observedAt: lateAt },
  } }] };
  const lateResponseSha = retain(Buffer.from(JSON.stringify(lateResponse)));
  writeFileSync(secondPath, encode({ ...second, evidenceSha256: lateResponseSha }));
  await assert.rejects(saveHostedPublicCheckpoint("2026q4", archive, entryHash, 3, formation, schedule, lateResponseSha, scorer),
    /original SEC response cannot postdate/);
  writeFileSync(secondPath, secondBytes);
  const parentPath = join(folder, "after-root.json"), parentBytes = readFileSync(parentPath);
  const tamperedParent = JSON.parse(parentBytes.toString("utf8"));
  tamperedParent.result.extra = "altered local parent";
  writeFileSync(parentPath, encode(tamperedParent));
  await assert.rejects(saveHostedPublicCheckpoint("2026q4", archive, entryHash, 3, formation, schedule, second.evidenceSha256, scorer),
    /verified parent checkpoint is missing or changed/);
  writeFileSync(parentPath, parentBytes);
  assert.equal((await saveHostedPublicCheckpoint("2026q4", archive, entryHash, 3, formation, schedule, second.evidenceSha256, scorer)).status, "stored");
  assert.deepEqual(await listHostedPublicCheckpointSeries("2026q4"), [{ entrySha256: entryHash, horizon: 3, evidenceSha256: second.evidenceSha256 }]);
  assert.deepEqual(await loadHostedPublicCheckpointEntry("2026q4", entryHash), entryBytes);
  assert.equal(await loadHostedPublicCheckpointEntry("2027q1", entryHash), null);
  const restored = join(directory, "restored");
  const result = await restoreHostedPublicCheckpoints("2026q4", restored, entryHash, 3, formation, schedule, scorer);
  assert.equal(result.status, "restored");
  assert.equal(result.revisions, 2);
  assert.deepEqual(readFileSync(join(restored, "checkpoints", "objects", sha256(raw))), raw);
  assert.deepEqual(readFileSync(join(restored, "checkpoints", "objects", sha256(wealth))), wealth);
  assert.deepEqual(readFileSync(join(restored, "entry", "reconciled", entryHash + ".json")), entryBytes);
  assert.ok(existsSync(join(restored, "checkpoints", entryHash, "3", `after-${first.evidenceSha256}.json`)));
  assert.equal((await restoreHostedPublicCheckpoints("2026q4", restored, entryHash, 3, formation, schedule)).status, "restored");
  assert.equal((await restoreHostedPublicCheckpoints("2026q4", join(directory, "calendar-extended"), entryHash, 3, formation, extended, scorer)).status, "restored");
  const conflict = join(directory, "conflict"), existing = join(conflict, "entry", "reconciled", entryHash + ".json");
  mkdirSync(join(conflict, "entry", "reconciled"), { recursive: true });
  writeFileSync(existing, "different evidence");
  await assert.rejects(restoreHostedPublicCheckpoints("2026q4", conflict, entryHash, 3, formation, schedule), /Conflicting checkpoint evidence/);
  assert.equal(readFileSync(existing, "utf8"), "different evidence");
  assert.equal(existsSync(join(conflict, "checkpoints")), false);
});
