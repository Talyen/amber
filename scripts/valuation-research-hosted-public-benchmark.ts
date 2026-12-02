import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { mergeBenchmarkEvidence } from "./valuation-research-benchmark-evidence.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { packageHostedBenchmarkWindow } from "./valuation-research-hosted-benchmark-window.ts";
import { hasHostedBenchmarkWindow } from "./valuation-research-hosted-benchmark-marker.ts";
import { restoreHostedPublicHoldingInput } from "./valuation-research-hosted-holding-input.ts";
import { currentCheckpoints, type CheckpointReceipt } from "./valuation-research-checkpoint.ts";
import { scorePublicCheckpointReplay, checkpointSessions, type CheckpointEvidence } from "./valuation-research-public-checkpoint-replay.ts";
import { listHostedPublicCheckpointSeries, restoreHostedPublicCheckpoints, saveHostedPublicCheckpoint } from "./valuation-research-public-checkpoint-store.ts";
import { publicCaptureHead } from "./valuation-research-public-capture-store.ts";
import { mergePublicEntryAttempts, readPublicShadowEntryAttempts } from "./valuation-research-public-shadow-entry-merge.ts";
import { calendarFrom, loadFormation } from "./valuation-research-public-shadow-review.ts";

type Schedule = ReturnType<typeof calendarFrom>;
type Horizon = 3 | 5 | 7;
type Operations = {
  schedule?: Schedule;
  head?: typeof publicCaptureHead;
  restore?: typeof restoreHostedPublicHoldingInput;
  packageWindow?: typeof packageHostedBenchmarkWindow;
};
const calendarFile = "research/valuation/prospective-calendar.json";
const digest = /^[a-f0-9]{64}$/;
const maxObject = 256 * 1024 * 1024;

/**
 * Restore a captured public cohort, replay any existing checkpoint and attach
 * verified benchmark observations. A verification run performs all scoring
 * and source checks in a temporary directory without publishing a checkpoint.
 */
export async function hostedPublicBenchmarkCheckpoint(quarter: string, horizon: Horizon, mode: "verify" | "publish",
  operations: Operations = {}) {
  assert.match(quarter, /^\d{4}q[1-4]$/);
  assert.ok([3, 5, 7].includes(horizon));
  assert.ok(mode === "verify" || mode === "publish");
  const now = Date.now(), schedule = operations.schedule ?? calendarFrom(calendarFile);
  const root = mkdtempSync(join(tmpdir(), "amber-hosted-public-benchmark-"));
  try {
    const head = await (operations.head ?? publicCaptureHead)(quarter);
    assert.ok(head && head.kind === "entry", "A verified hosted public entry is required.");
    const capture = await (operations.restore ?? restoreHostedPublicHoldingInput)(root, quarter);
    assert.ok(capture.status === "restored" && capture.sha256 === head.sha256,
      "The hosted capture changed during restore. Retry with its current entry.");
    const archive = capture.path;
    const decisionBytes = readFileSync(join(archive, "decision", "steps", "forecast", "decision-forecast-ledger.json"));
    const decisionSha256 = sha256(decisionBytes);
    const attempts = readPublicShadowEntryAttempts(join(archive, "entry"), decisionSha256);
    assert.ok(attempts.length, "The public entry capture has no execution attempts.");
    const entryBytes = Buffer.from(encode(mergePublicEntryAttempts(attempts)));
    const entryHash = sha256(entryBytes);
    const entryPath = join(archive, "entry", "reconciled", `${entryHash}.json`);
    mkdirSync(join(archive, "entry", "reconciled"), { recursive: true, mode: 0o700 });
    if (existsSync(entryPath)) assert.deepEqual(readFileSync(entryPath), entryBytes, "The reconciled public entry changed.");
    else writeFileSync(entryPath, entryBytes, { flag: "wx", mode: 0o600 });
    const formation = loadFormation(archive, entryHash, schedule.calendar, entryBytes);
    assert.equal(formation.quarter.id, `public-shadow-${quarter}`);
    const execution = checkpointSessions(formation.quarter, schedule.calendar, horizon).execution;
    assert.ok(execution && Date.parse(execution.closeAt) <= now, "The benchmark checkpoint has not matured.");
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

    const output = join(root, "benchmark-package");
    await (operations.packageWindow ?? packageHostedBenchmarkWindow)(schedule.calendar, formation.quarter.decision.date,
      execution.date, output, now);
    const packageBytes = readFileSync(join(output, "benchmark-package.json"));
    const provenanceBytes = readFileSync(join(output, "hosted-benchmark-window.json"));
    const packaged = JSON.parse(packageBytes.toString("utf8")) as { supportingFiles: { name: string }[] };
    const files = new Map(packaged.supportingFiles.map(({ name }) => {
      assert.match(name, /^benchmark-[a-f0-9]{64}$/);
      return [name, readFileSync(join(output, name))] as const;
    }));
    const requiredBenchmarks = [...new Set(formation.forecasts.flatMap(({ broadBenchmark, sizeBenchmark }) =>
      [broadBenchmark, sizeBenchmark].filter((symbol): symbol is string => typeof symbol === "string" && symbol.length > 0)))].sort();
    const priorBytes = prior ? findRetainedRaw(prior.evidenceSha256) : undefined;
    const merged = mergeBenchmarkEvidence({
      ...formation, calendar: schedule.calendar, horizon, observedAt: now, requiredBenchmarks, packageBytes, provenanceBytes, files,
      ...(prior && priorBytes ? { previous: { evidenceBytes: priorBytes, evidenceSha256: prior.evidenceSha256 },
        readPreviousObject: findRetainedRaw } : {}),
    });
    const currentHead = await (operations.head ?? publicCaptureHead)(quarter);
    assert.ok(currentHead?.kind === "entry" && currentHead.sha256 === head.sha256,
      "The hosted public capture changed during benchmark reconstruction.");
    const previous = priorBytes ? JSON.parse(priorBytes.toString("utf8")) as CheckpointEvidence : undefined;
    if (merged.status === "unchanged" && previous && prior && hasHostedBenchmarkWindow(previous, prior.result,
      { captureSha256: head.sha256, from: formation.quarter.decision.date, through: execution.date, benchmarks: requiredBenchmarks })) {
      return { status: "unchanged" as const, quarter, horizon, entrySha256: entryHash, evidenceSha256: merged.evidenceSha256 };
    }
    const evidence = merged.status === "revised" ? merged.evidence : {
      ...previous!, observedAt: new Date(now).toISOString(),
      supersedes: { sha256: prior!.evidenceSha256, reason: "Bind verified benchmark observations to the captured entry." },
    };
    if (merged.status === "revised") {
      for (const attachment of merged.attachments) assert.equal(retainRaw(attachment.bytes), attachment.sha256);
    }
    const supporting = evidence.sources.wealth?.supportingFiles;
    assert.ok(supporting, "Benchmark provenance requires wealth source attachments.");
    for (const bytes of [packageBytes, provenanceBytes]) {
      const hash = retainRaw(bytes), name = `benchmark-proof-${hash}`;
      const same = supporting.find((pin) => pin.sha256 === hash || pin.name === name);
      if (same) assert.ok(same.sha256 === hash && same.name === name, "Benchmark provenance conflicts with a prior source.");
      else supporting.push({ name, sha256: hash });
    }
    evidence.hostedBenchmark = {
      captureSha256: head.sha256, from: formation.quarter.decision.date, through: execution.date,
      packageSha256: sha256(packageBytes), provenanceSha256: sha256(provenanceBytes), benchmarks: requiredBenchmarks,
      inputSha256s: evidence.benchmarkInputs!.map(({ sha256: hash }) => hash).sort(),
    };
    const result = scorePublicCheckpointReplay({ ...formation, calendar: schedule.calendar, evidence,
      directory: output, now, prior, retainRaw, findRetainedRaw });
    const evidenceSha256 = retainRaw(Buffer.from(encode(evidence)));
    if (mode === "verify") return { status: "verified" as const, quarter, horizon, entrySha256: entryHash, evidenceSha256 };
    assert.equal(retainRaw(schedule.calendarBytes), schedule.calendarSha256);
    const scorerFiles = ["public-checkpoint-replay", "public-paired-wealth", "actuals", "sec-checkpoints", "cash-conversion",
      "calibration", "benchmark-track", "benchmark-evidence", "wealth", "time"];
    const scorerSha256 = sha256(encode(scorerFiles.map((name) => {
      const path = `scripts/valuation-research-${name}.ts`;
      return [path, sha256(readFileSync(path))];
    })));
    const receipt = { schemaVersion: 1, quarter: formation.quarter.id, decisionManifestSha256: formation.decisionManifestSha256,
      entrySha256: entryHash, evidenceSha256, recordedAt: new Date(now).toISOString(), calendarSha256: schedule.calendarSha256,
      scorerSha256, runtime: process.version, supersedes: evidence.supersedes, result };
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(join(folder, `after-${prior?.evidenceSha256 ?? "root"}.json`), encode(receipt), { flag: "wx", mode: 0o600 });
    const stored = await saveHostedPublicCheckpoint(quarter, archive, entryHash, horizon, formation, schedule,
      evidenceSha256, scorePublicCheckpointReplay);
    return { status: stored.status, quarter, horizon, entrySha256: entryHash, evidenceSha256: stored.evidenceSha256 };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

if (import.meta.main) {
  const [mode, quarter, years, ...extra] = process.argv.slice(2);
  assert.ok(!extra.length && (mode === "verify" || mode === "publish") && quarter && years,
    "Use verify|publish QUARTER 3|5|7.");
  try {
    console.log(JSON.stringify(await hostedPublicBenchmarkCheckpoint(quarter, Number(years) as Horizon, mode)));
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    console.error(typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? `Hosted benchmark checkpoint failed (SQLSTATE ${code}).` :
      error instanceof Error ? error.message : "Hosted benchmark checkpoint failed.");
    process.exitCode = 1;
  }
}
