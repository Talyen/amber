import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { currentCheckpoints, type CheckpointReceipt } from "./valuation-research-checkpoint.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { scorePublicCheckpointReplay } from "./valuation-research-public-checkpoint-replay.ts";
import { listHostedPublicCheckpointSeries, restoreHostedPublicCheckpoints, saveHostedPublicCheckpoint } from "./valuation-research-public-checkpoint-store.ts";
import { calendarFrom, loadFormation } from "./valuation-research-public-shadow-review.ts";
import { attachCollectedFundamentals, collectSecCheckpoint, createResearchEdgarDownload,
  unfinishedOperatingTargets, type Edgardownload } from "./valuation-research-sec-checkpoints.ts";

type Schedule = ReturnType<typeof calendarFrom>;
type Horizon = 1 | 3 | 5;
const maxObject = 256 * 1024 * 1024;
export const publicSecIssuersPerAttempt = 24;
const digest = /^[a-f0-9]{64}$/;
const read = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;

function writeOnce(path: string, bytes: Buffer) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (existsSync(path)) {
    assert.deepEqual(readFileSync(path), bytes, "Existing checkpoint object differs.");
    return;
  }
  const temp = mkdtempSync(join(dirname(path), ".pending-sec-"));
  try {
    const file = join(temp, "data");
    writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
    try { linkSync(file, path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      assert.deepEqual(readFileSync(path), bytes, "Concurrent checkpoint object differs.");
    }
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

function archiveObjects(archive: string) {
  const folder = join(archive, "checkpoints", "objects");
  const findRetainedRaw = (hash: string) => {
    assert.match(hash, digest);
    const path = join(folder, hash);
    const bytes = existsSync(path) ? readFileSync(path) : gunzipSync(readFileSync(path + ".gz"), { maxOutputLength: maxObject });
    assert.ok(bytes.length <= maxObject && sha256(bytes) === hash, "Checkpoint source object failed verification.");
    return bytes;
  };
  const retainRaw = (bytes: Buffer) => {
    assert.ok(bytes.length <= maxObject);
    const hash = sha256(bytes), path = join(folder, hash);
    if (existsSync(path + ".gz")) assert.deepEqual(findRetainedRaw(hash), bytes);
    else writeOnce(path, bytes);
    return hash;
  };
  return { folder, findRetainedRaw, retainRaw };
}

function localSeries(archive: string, entry: string, horizon: Horizon) {
  const folder = join(archive, "checkpoints", entry, String(horizon));
  const receipts = existsSync(folder) ? readdirSync(folder).filter((file) => /^after-(?:root|[a-f0-9]{64})\.json$/.test(file))
    .map((file) => {
      const receipt = read<CheckpointReceipt>(join(folder, file));
      assert.equal(file, `after-${receipt.supersedes?.sha256 ?? "root"}.json`);
      return receipt;
    }) : [];
  assert.ok(receipts.every((receipt) => receipt.entrySha256 === entry && receipt.result.horizon === horizon));
  return { folder, receipts, head: currentCheckpoints(receipts).get(horizon) };
}

/**
 * Collect one matured public cohort and horizon. The caller owns scheduling,
 * task locking, attempts and a fresh, independently verified capture restore.
 * Capture revalidation is mandatory before collection and before publication.
 */
export async function collectHostedPublicSec(input: {
  quarter: string; archive: string; entrySha256: string; horizon: Horizon; schedule: Schedule; observedAt: number;
  issuerIds: readonly string[]; verifyCurrentCapture: () => Promise<void>; download?: Edgardownload;
  onObservation?: (coverage: { observation: Buffer; sources: { sha256: string; path: string }[];
    securitiesRequested: number; securitiesAdded: number; issuerStatuses: Record<string, number> }) => void;
}) {
  const { quarter, archive, entrySha256, horizon, schedule, observedAt } = input;
  assert.match(quarter, /^[0-9]{4}q[1-4]$/);
  assert.match(entrySha256, digest);
  assert.ok([1, 3, 5].includes(horizon) && Number.isFinite(observedAt) && observedAt <= Date.now());
  assert.ok(input.issuerIds.length > 0 && input.issuerIds.length <= publicSecIssuersPerAttempt &&
    new Set(input.issuerIds).size === input.issuerIds.length && input.issuerIds.every((issuer) => /^\d{10}$/.test(issuer)),
  "A hosted SEC attempt needs 1–24 distinct issuer identifiers.");
  await input.verifyCurrentCapture();
  const entry = readFileSync(join(archive, "entry", "reconciled", entrySha256 + ".json"));
  const formation = loadFormation(archive, entrySha256, schedule.calendar, entry);
  assert.equal(formation.quarter.id, `public-shadow-${quarter}`);
  const decision = schedule.calendar.coveredAnniversaryClose(formation.quarter.decision.date, horizon);
  const end = horizon === 1 ? decision : schedule.calendar.coveredAnniversaryClose(formation.quarter.entry.date, horizon);
  assert.ok(decision && end && Date.parse(end.closeAt) <= observedAt, "The registered checkpoint has not matured.");
  const remote = (await listHostedPublicCheckpointSeries(quarter)).filter((item) => item.entrySha256 === entrySha256 && item.horizon === horizon);
  assert.ok(remote.length <= 1);
  if (remote.length) {
    const restored = await restoreHostedPublicCheckpoints(quarter, archive, entrySha256, horizon, formation, schedule, scorePublicCheckpointReplay);
    assert.ok(restored.status === "restored" && restored.evidenceSha256 === remote[0].evidenceSha256,
      "The checkpoint changed during restore. Retry this task.");
  }
  const { folder, head } = localSeries(archive, entrySha256, horizon);
  assert.equal(head?.evidenceSha256 ?? null, remote[0]?.evidenceSha256 ?? null, "Local checkpoint is not the hosted head.");
  assert.ok(!head || Date.parse(head.result.observedAt) <= observedAt, "Observation precedes the previous checkpoint.");
  const selected = new Set(input.issuerIds);
  const targets = unfinishedOperatingTargets(formation.forecasts, head).filter(({ issuerId }) => selected.has(issuerId));
  if (!targets.length) return { status: "no-remaining-public-filing-targets" as const, securitiesRequested: 0 };
  const temp = mkdtempSync(join(archive, ".hosted-sec-"));
  try {
    const objects = archiveObjects(archive);
    const collection = await collectSecCheckpoint({ targets, horizon, formationDate: formation.quarter.decision.date,
      observedAt: new Date(observedAt).toISOString(), directory: temp,
      download: input.download ?? createResearchEdgarDownload(process.env.SEC_USER_AGENT ?? "AmberStocks research@amberstocks.com"),
      retainOriginal: objects.retainRaw });
    // Do not retain exception messages in durable observations or logs.
    const issuers = collection.receipt.map(({ detail: _detail, ...receipt }) => receipt);
    const observation = Buffer.from(encode({ quarter: formation.quarter.id, horizon,
      observedAt: new Date(observedAt).toISOString(), issuers, status: collection.issuerStatuses }));
    const sourceObservation = objects.retainRaw(observation);
    const sources = [...new Set(issuers.flatMap((issuer) => issuer.evidence.map((pin) => pin.sha256)))].sort()
      .map((hash) => {
        const path = join(objects.folder, hash);
        if (!existsSync(path)) writeOnce(path, objects.findRetainedRaw(hash));
        return { sha256: hash, path };
      });
    const coverage = { sourceObservation, observation, sources, securitiesRequested: targets.length,
      securitiesAdded: collection.rows.length, issuerStatuses: collection.issuerStatuses };
    input.onObservation?.(coverage);
    if (!collection.rows.length) return { status: collection.issuerStatuses["source-unavailable"] === collection.receipt.length
      ? "source-unavailable" as const : "no-new-comparable-public-filings" as const, ...coverage };
    const evidence = attachCollectedFundamentals({ quarter: formation.quarter.id, horizon, observedAt: new Date(observedAt).toISOString(),
      decisionManifestSha256: formation.decisionManifestSha256, entrySha256 }, collection,
    head ? { evidence: JSON.parse(objects.findRetainedRaw(head.evidenceSha256).toString("utf8")), evidenceSha256: head.evidenceSha256 } : undefined);
    evidence.secCollection!.observationSha256 = sourceObservation;
    const evidenceBytes = Buffer.from(encode(evidence));
    const recordedAt = Math.max(observedAt, Date.now());
    const result = scorePublicCheckpointReplay({ ...formation, calendar: schedule.calendar, evidence, directory: temp,
      now: recordedAt, prior: head, ...objects });
    assert.equal(objects.retainRaw(schedule.calendarBytes), schedule.calendarSha256);
    const evidenceSha256 = objects.retainRaw(evidenceBytes);
    const scorerFiles = ["public-checkpoint-replay", "public-paired-wealth", "actuals", "sec-checkpoints", "cash-conversion",
      "calibration", "benchmark-track", "wealth", "time"];
    const scorerSha256 = sha256(encode(scorerFiles.map((name) => {
      const path = `scripts/valuation-research-${name}.ts`;
      return [path, sha256(readFileSync(path))];
    })));
    const receipt = { schemaVersion: 1, quarter: formation.quarter.id, decisionManifestSha256: formation.decisionManifestSha256,
      entrySha256, evidenceSha256, recordedAt: new Date(recordedAt).toISOString(), calendarSha256: schedule.calendarSha256,
      scorerSha256, runtime: process.version, supersedes: evidence.supersedes, result };
    const bytes = Buffer.from(encode(receipt));
    const path = join(folder, `after-${head?.evidenceSha256 ?? "root"}.json`);
    writeOnce(path, bytes);
    await input.verifyCurrentCapture();
    const published = await saveHostedPublicCheckpoint(quarter, archive, entrySha256, horizon, formation, schedule,
      evidenceSha256, scorePublicCheckpointReplay);
    return { status: "checkpoint-appended" as const, ...coverage, evidenceSha256: published.evidenceSha256 };
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
