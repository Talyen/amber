import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { restoreHostedPublicHoldingInput } from "./valuation-research-hosted-holding-input.ts";
import { currentCheckpoints } from "./valuation-research-checkpoint.ts";
import { scorePublicCheckpointReplay, type CheckpointEvidence, type CheckpointReceipt } from "./valuation-research-public-checkpoint-replay.ts";
import { listHostedPublicCheckpointSeries, loadHostedPublicCheckpointEntry,
  restoreHostedPublicCheckpoints, saveHostedPublicCheckpoint } from "./valuation-research-public-checkpoint-store.ts";
import { publicCaptureHead } from "./valuation-research-public-capture-store.ts";
import { mergePublicEntryAttempts, readPublicShadowEntryAttempts } from "./valuation-research-public-shadow-entry-merge.ts";
import { calendarFrom, loadFormation } from "./valuation-research-public-shadow-review.ts";

type Schedule = ReturnType<typeof calendarFrom>;
type Horizon = 1 | 3 | 5 | 7;
export type HostedPublicCheckpointOptions = { schedule?: Schedule; head?: typeof publicCaptureHead;
  restore?: typeof restoreHostedPublicHoldingInput;
  beforeCheckpointRestore?: (formation: ReturnType<typeof loadFormation>, schedule: Schedule) => void };
const digest = /^[a-f0-9]{64}$/;
const maxObject = 256 * 1024 * 1024;

type HostedCheckpoint = {
  root: string; archive: string; folder: string; schedule: Schedule; formation: ReturnType<typeof loadFormation>;
  prior: CheckpointReceipt | undefined; captureSha256: string; entryHash: string;
  findRetainedRaw: (hash: string) => Buffer; retainRaw: (bytes: Buffer) => string; assertCaptureCurrent: () => Promise<void>;
};

/** Restore one public capture and replay the pinned checkpoint chain before the caller acts on it. */
export async function withHostedPublicCheckpoint<T>(quarter: string, horizon: Horizon, operations: HostedPublicCheckpointOptions,
  run: (checkpoint: HostedCheckpoint) => Promise<T>, pinnedEntry?: string) {
  assert.match(quarter, /^\d{4}q[1-4]$/);
  if (pinnedEntry) assert.match(pinnedEntry, digest);
  const schedule = operations.schedule ?? calendarFrom("research/valuation/prospective-calendar.json");
  const root = mkdtempSync(join(tmpdir(), "amber-hosted-public-checkpoint-"));
  try {
    const readHead = operations.head ?? publicCaptureHead;
    const head = await readHead(quarter);
    assert.ok(head && head.kind === "entry", "A verified hosted public entry is required.");
    const capture = await (operations.restore ?? restoreHostedPublicHoldingInput)(root, quarter);
    assert.ok(capture.status === "restored" && capture.sha256 === head.sha256,
      "The hosted capture changed during restore. Retry with its current entry.");
    const archive = capture.path;
    const decisionBytes = readFileSync(join(archive, "decision", "steps", "forecast", "decision-forecast-ledger.json"));
    const decisionSha256 = sha256(decisionBytes);
    const attempts = readPublicShadowEntryAttempts(join(archive, "entry"), decisionSha256);
    assert.ok(attempts.length, "The public entry capture has no execution attempts.");
    const latestEntry = Buffer.from(encode(mergePublicEntryAttempts(attempts)));
    const currentEntryHash = sha256(latestEntry);
    const entryHash = pinnedEntry ?? currentEntryHash;
    const entryBytes = entryHash === currentEntryHash ? latestEntry : await loadHostedPublicCheckpointEntry(quarter, entryHash);
    assert.ok(entryBytes && sha256(entryBytes) === entryHash, "The pinned checkpoint entry is missing.");
    const entryPath = join(archive, "entry", "reconciled", `${entryHash}.json`);
    mkdirSync(join(archive, "entry", "reconciled"), { recursive: true, mode: 0o700 });
    if (existsSync(entryPath)) assert.deepEqual(readFileSync(entryPath), entryBytes, "The reconciled public entry changed.");
    else writeFileSync(entryPath, entryBytes, { flag: "wx", mode: 0o600 });
    const formation = loadFormation(archive, entryHash, schedule.calendar, entryBytes);
    assert.equal(formation.quarter.id, `public-shadow-${quarter}`);
    operations.beforeCheckpointRestore?.(formation, schedule);
    const remote = (await listHostedPublicCheckpointSeries(quarter)).filter((item) =>
      item.entrySha256 === entryHash && item.horizon === horizon);
    assert.ok(remote.length <= 1, "Multiple hosted checkpoint heads were found.");
    if (remote.length) {
      const restored = await restoreHostedPublicCheckpoints(quarter, archive, entryHash, horizon, formation, schedule, scorePublicCheckpointReplay);
      assert.ok(restored.status === "restored" && restored.evidenceSha256 === remote[0].evidenceSha256,
        "The checkpoint changed during restore. Retry with the current revision.");
    }
    const folder = join(archive, "checkpoints", entryHash, String(horizon));
    const receipts = existsSync(folder) ? readdirSync(folder).filter((name) => /^after-(?:root|[a-f0-9]{64})\.json$/.test(name))
      .map((name) => JSON.parse(readFileSync(join(folder, name), "utf8")) as CheckpointReceipt) : [];
    const prior = currentCheckpoints(receipts).get(horizon);
    assert.equal(prior?.evidenceSha256 ?? null, remote[0]?.evidenceSha256 ?? null,
      "The verified local checkpoint does not match the hosted head.");
    const objectDir = join(archive, "checkpoints", "objects");
    const findRetainedRaw = (hash: string) => {
      assert.match(hash, digest);
      const path = join(objectDir, hash);
      const bytes = existsSync(path) ? readFileSync(path) : gunzipSync(readFileSync(path + ".gz"), { maxOutputLength: maxObject });
      assert.ok(bytes.length <= maxObject && sha256(bytes) === hash, "A checkpoint source object changed.");
      return bytes;
    };
    const retainRaw = (bytes: Buffer) => {
      const hash = sha256(bytes), path = join(objectDir, hash);
      assert.ok(bytes.length <= maxObject);
      mkdirSync(objectDir, { recursive: true, mode: 0o700 });
      if (existsSync(path) || existsSync(path + ".gz")) assert.deepEqual(findRetainedRaw(hash), bytes);
      else writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
      return hash;
    };
    async function assertCaptureCurrent() {
      const latest = await readHead(quarter);
      assert.ok(latest?.kind === "entry" && latest.sha256 === head?.sha256,
        "The hosted public capture changed during checkpoint review.");
    }
    return await run({ root, archive, folder, schedule, formation, prior, captureSha256: head.sha256, entryHash,
      findRetainedRaw, retainRaw, assertCaptureCurrent });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

export async function publishHostedPublicCheckpointRevision(quarter: string, checkpoint: HostedCheckpoint,
  evidence: CheckpointEvidence, result: ReturnType<typeof scorePublicCheckpointReplay>, now: number, scorerFiles: readonly string[]) {
  const { archive, folder, schedule, formation, entryHash, prior, retainRaw, assertCaptureCurrent } = checkpoint;
  await assertCaptureCurrent();
  const evidenceSha256 = retainRaw(Buffer.from(encode(evidence)));
  assert.equal(retainRaw(schedule.calendarBytes), schedule.calendarSha256);
  const scorerSha256 = sha256(encode(scorerFiles.map((name) => {
    const path = `scripts/valuation-research-${name}.ts`;
    return [path, sha256(readFileSync(path))];
  })));
  const receipt = { schemaVersion: 1, quarter: formation.quarter.id, decisionManifestSha256: formation.decisionManifestSha256,
    entrySha256: entryHash, evidenceSha256, recordedAt: new Date(now).toISOString(), calendarSha256: schedule.calendarSha256,
    scorerSha256, runtime: process.version, supersedes: evidence.supersedes, result };
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, `after-${prior?.evidenceSha256 ?? "root"}.json`), encode(receipt), { flag: "wx", mode: 0o600 });
  return saveHostedPublicCheckpoint(quarter, archive, entryHash, evidence.horizon, formation, schedule,
    evidenceSha256, scorePublicCheckpointReplay);
}
