import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mergeBenchmarkEvidence } from "./valuation-research-benchmark-evidence.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { packageHostedBenchmarkWindow } from "./valuation-research-hosted-benchmark-window.ts";
import { hasHostedBenchmarkWindow } from "./valuation-research-hosted-benchmark-marker.ts";
import { scorePublicCheckpointReplay, checkpointSessions, type CheckpointEvidence } from "./valuation-research-public-checkpoint-replay.ts";
import { publishHostedPublicCheckpointRevision, withHostedPublicCheckpoint,
  type HostedPublicCheckpointOptions } from "./valuation-research-hosted-public-checkpoint.ts";

type Horizon = 3 | 5 | 7;
type Operations = HostedPublicCheckpointOptions & { packageWindow?: typeof packageHostedBenchmarkWindow };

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
  const now = Date.now();
  return withHostedPublicCheckpoint(quarter, horizon, {
    ...operations,
    beforeCheckpointRestore(formation, schedule) {
      const exit = checkpointSessions(formation.quarter, schedule.calendar, horizon).execution;
      assert.ok(exit && Date.parse(exit.closeAt) <= now, "The benchmark checkpoint has not matured.");
    },
  }, async (checkpoint) => {
    const { root, schedule, formation, prior, captureSha256, entryHash,
      findRetainedRaw, retainRaw, assertCaptureCurrent } = checkpoint;
    const execution = checkpointSessions(formation.quarter, schedule.calendar, horizon).execution;
    assert.ok(execution);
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
    await assertCaptureCurrent();
    const previous = priorBytes ? JSON.parse(priorBytes.toString("utf8")) as CheckpointEvidence : undefined;
    if (merged.status === "unchanged" && previous && prior && hasHostedBenchmarkWindow(previous, prior.result,
      { captureSha256, from: formation.quarter.decision.date, through: execution.date, benchmarks: requiredBenchmarks })) {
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
      captureSha256, from: formation.quarter.decision.date, through: execution.date,
      packageSha256: sha256(packageBytes), provenanceSha256: sha256(provenanceBytes), benchmarks: requiredBenchmarks,
      inputSha256s: evidence.benchmarkInputs!.map(({ sha256: hash }) => hash).sort(),
    };
    const result = scorePublicCheckpointReplay({ ...formation, calendar: schedule.calendar, evidence,
      directory: output, now, prior, retainRaw, findRetainedRaw });
    const evidenceSha256 = retainRaw(Buffer.from(encode(evidence)));
    if (mode === "verify") return { status: "verified" as const, quarter, horizon, entrySha256: entryHash, evidenceSha256 };
    const stored = await publishHostedPublicCheckpointRevision(quarter, checkpoint, evidence, result, now,
      ["public-checkpoint-replay", "public-paired-wealth", "actuals", "sec-checkpoints", "cash-conversion",
        "calibration", "benchmark-track", "benchmark-evidence", "wealth", "time"]);
    return { status: stored.status, quarter, horizon, entrySha256: entryHash, evidenceSha256: stored.evidenceSha256 };
  });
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
