import assert from "node:assert/strict";
import { reconstructBenchmarkWindows, type BenchmarkInputs } from "./valuation-research-benchmark-track.ts";
import { checkpointSessions, type CheckpointEvidence, type CheckpointHorizon } from "./valuation-research-checkpoint.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import type { ProspectiveQuarter } from "./valuation-research-prospective-clock.ts";
import type { ResearchCalendar } from "./valuation-research-time.ts";

type Pin = { name: string; sha256: string };
type Collection = { month: string; collectionSha256: string };
type BenchmarkPackage = {
  schemaVersion: 1; from: string; through: string; collections: Collection[];
  coverage: ReturnType<typeof reconstructBenchmarkWindows>["coverage"][];
  benchmarkInputs: Pin[]; supportingFiles: Pin[];
};
type Provenance = {
  schemaVersion: 1; from: string; through: string; packageSha256: string;
  archives: { month: string; selectionSha256: string; sha256: string }[];
};
type Previous = { evidenceBytes: Buffer; evidenceSha256: string };
type Attachment = Pin & { bytes: Buffer };
const digest = /^[a-f0-9]{64}$/;
const funds = ["IJR", "MDY", "SPY"];

function verifiedPin(pin: Pin, bytes: Buffer | undefined) {
  assert.ok(pin && /^benchmark-[a-f0-9]{64}$/.test(pin.name) && digest.test(pin.sha256) &&
    pin.name === `benchmark-${pin.sha256}`, "Invalid packaged benchmark pin.");
  assert.ok(bytes && bytes.length && sha256(bytes) === pin.sha256, "Packaged benchmark attachment is missing or changed.");
  return bytes;
}

/**
 * Checkpoint benchmark packages come from packageHostedBenchmarkWindow, which
 * verifies their immutable monthly archives and original source responses.
 * This function checks the package again and never writes any state.
 */
export function mergeBenchmarkEvidence(input: {
  quarter: ProspectiveQuarter; calendar: ResearchCalendar; horizon: CheckpointHorizon;
  decisionManifestSha256: string; entrySha256: string; observedAt: number;
  requiredBenchmarks: readonly string[];
  packageBytes: Buffer; provenanceBytes: Buffer; files: ReadonlyMap<string, Buffer>;
  previous?: Previous; readPreviousObject?: (sha256: string) => Buffer;
}) {
  const { quarter, calendar, horizon, decisionManifestSha256, entrySha256, observedAt, requiredBenchmarks,
    packageBytes, provenanceBytes, files } = input;
  assert.match(decisionManifestSha256, digest);
  assert.match(entrySha256, digest);
  assert.ok(horizon === 3 || horizon === 5 || horizon === 7, "Benchmark wealth checkpoints use 3, 5 or 7 years.");
  assert.ok(requiredBenchmarks.length && new Set(requiredBenchmarks).size === requiredBenchmarks.length &&
    requiredBenchmarks.every((fund) => funds.includes(fund)), "Use the distinct benchmark identifiers from the frozen formation.");
  const execution = checkpointSessions(quarter, calendar, horizon).execution;
  assert.ok(execution && Number.isFinite(observedAt) && observedAt >= Date.parse(execution.closeAt),
    "Benchmark evidence must follow the registered execution-horizon close.");
  const receipt = JSON.parse(packageBytes.toString("utf8")) as BenchmarkPackage;
  const provenance = JSON.parse(provenanceBytes.toString("utf8")) as Provenance;
  assert.ok(receipt.schemaVersion === 1 && provenance.schemaVersion === 1 &&
    receipt.from === quarter.decision.date && receipt.through === execution.date &&
    provenance.from === receipt.from && provenance.through === receipt.through &&
    provenance.packageSha256 === sha256(packageBytes), "The benchmark package has a different checkpoint window or digest.");
  assert.ok(Array.isArray(receipt.collections) && receipt.collections.length && Array.isArray(provenance.archives) && provenance.archives.length);
  const collectionMonths = new Set<string>();
  for (const collection of receipt.collections) {
    assert.ok(/^\d{4}-(0[1-9]|1[0-2])$/.test(collection.month) && digest.test(collection.collectionSha256) &&
      !collectionMonths.has(collection.month), "Invalid monthly benchmark collection receipt.");
    collectionMonths.add(collection.month);
  }
  const archiveKeys = new Set<string>();
  for (const archive of provenance.archives) {
    const key = `${archive.month}/${archive.selectionSha256}`;
    assert.ok(collectionMonths.has(archive.month) && digest.test(archive.selectionSha256) && digest.test(archive.sha256) &&
      !archiveKeys.has(key), "Invalid hosted benchmark archive provenance.");
    archiveKeys.add(key);
  }
  assert.deepEqual(new Set(provenance.archives.map(({ month }) => month)), collectionMonths,
    "Each monthly benchmark collection needs an original hosted archive.");
  assert.ok(Array.isArray(receipt.supportingFiles) && receipt.supportingFiles.length &&
    Array.isArray(receipt.benchmarkInputs) && receipt.benchmarkInputs.length);
  const sources = new Map<string, { pin: Pin; bytes: Buffer }>();
  for (const pin of receipt.supportingFiles) {
    const bytes = verifiedPin(pin, files.get(pin.name));
    assert.ok(!sources.has(pin.sha256), "Duplicate packaged benchmark source.");
    sources.set(pin.sha256, { pin, bytes });
  }
  assert.equal(files.size, sources.size, "Unexpected or missing packaged benchmark files.");
  const normalized = new Map<string, BenchmarkInputs>();
  for (const pin of receipt.benchmarkInputs) {
    const source = sources.get(pin.sha256);
    assert.ok(source && source.pin.name === pin.name && !normalized.has(pin.sha256), "Unpinned or duplicate benchmark input.");
    normalized.set(pin.sha256, JSON.parse(source.bytes.toString("utf8")) as BenchmarkInputs);
  }
  const originalSources = new Set([...sources.keys()].filter((hash) => !normalized.has(hash)));
  assert.ok(originalSources.size, "Original benchmark sources are required.");
  const grouped = Map.groupBy([...normalized.values()], ({ id }) => id);
  assert.deepEqual([...grouped.keys()].sort(), funds, "A complete SPY, MDY and IJR benchmark package is required.");
  const coverage = funds.map((fund) =>
    reconstructBenchmarkWindows(grouped.get(fund)!, calendar, receipt.from, receipt.through, observedAt, originalSources).coverage);
  assert.equal(encode(coverage), encode(receipt.coverage), "Benchmark coverage does not replay from its pinned source files.");
  const selected = new Map([...normalized].filter(([, data]) => requiredBenchmarks.includes(data.id)));

  let previous: CheckpointEvidence | undefined;
  if (input.previous) {
    assert.match(input.previous.evidenceSha256, digest);
    assert.equal(sha256(input.previous.evidenceBytes), input.previous.evidenceSha256, "The prior checkpoint evidence changed.");
    previous = JSON.parse(input.previous.evidenceBytes.toString("utf8")) as CheckpointEvidence;
    assert.ok(previous.schemaVersion === 1 && previous.quarter === quarter.id && previous.horizon === horizon &&
      previous.decisionManifestSha256 === decisionManifestSha256 && previous.entrySha256 === entrySha256 &&
      Number.isFinite(Date.parse(previous.observedAt)) && Date.parse(previous.observedAt) <= observedAt &&
      previous.sources && Array.isArray(previous.rows) && Array.isArray(previous.benchmarks),
    "The prior checkpoint has a different freeze, horizon or observation clock.");
  }
  const priorMarket = previous?.sources.wealth;
  const priorFiles = priorMarket?.supportingFiles ?? [];
  assert.ok(Array.isArray(priorFiles));
  const attachments = new Map<string, Pin>();
  const names = new Map<string, string>();
  for (const pin of priorFiles) {
    assert.ok(pin && /^[\w.-]+$/.test(pin.name) && pin.name !== "." && pin.name !== ".." && digest.test(pin.sha256) &&
      !attachments.has(pin.sha256) && !names.has(pin.name), "Invalid prior wealth attachments.");
    attachments.set(pin.sha256, pin);
    names.set(pin.name, pin.sha256);
  }
  const priorInputs = previous?.benchmarkInputs ?? [];
  assert.ok(Array.isArray(priorInputs));
  for (const pin of priorInputs) {
    assert.ok(attachments.get(pin.sha256)?.name === pin.name, "A prior benchmark input lacks its pinned market attachment.");
  }
  assert.equal(new Set(priorInputs.map(({ sha256: hash }) => hash)).size, priorInputs.length);
  const priorNormalized = new Map(priorInputs.map(({ sha256: hash }) => {
    const bytes = sources.get(hash)?.bytes ?? input.readPreviousObject?.(hash);
    assert.ok(bytes && sha256(bytes) === hash, "A prior normalized benchmark input is missing or changed.");
    const data = JSON.parse(bytes.toString("utf8")) as BenchmarkInputs;
    assert.ok(requiredBenchmarks.includes(data.id), "A prior normalized benchmark is outside the frozen formation.");
    return [hash, data] as const;
  }));
  assert.ok(!previous?.benchmarks.some(({ id }) => requiredBenchmarks.includes(id)),
    "A separately recorded benchmark must be reconciled before adding a reconstructed track.");
  const priorInputSet = new Set(priorInputs.map(({ sha256: hash }) => hash));
  if ([...selected.keys()].every((hash) => priorInputSet.has(hash)) &&
      [...originalSources].every((hash) => attachments.has(hash))) {
    return { status: "unchanged" as const, evidenceSha256: input.previous!.evidenceSha256 };
  }
  const newAttachments: Attachment[] = [];
  function add(hash: string, bytes: Buffer, proposedName: string) {
    const existing = attachments.get(hash);
    if (existing) return existing;
    assert.ok(!names.has(proposedName), "Benchmark attachment conflicts with an existing market filename.");
    const pin = { name: proposedName, sha256: hash };
    attachments.set(hash, pin);
    names.set(pin.name, hash);
    newAttachments.push({ ...pin, bytes });
    return pin;
  }
  for (const { pin, bytes } of sources.values()) add(pin.sha256, bytes, pin.name);
  for (const bytes of [packageBytes, provenanceBytes]) {
    const hash = sha256(bytes);
    add(hash, bytes, `benchmark-proof-${hash}`);
  }
  const combinedInputs = new Map(priorInputs.map((pin) => [pin.sha256, pin]));
  for (const hash of selected.keys()) combinedInputs.set(hash, attachments.get(hash)!);
  const combinedSources = new Set([...attachments.keys()].filter((hash) => !combinedInputs.has(hash) && !normalized.has(hash)));
  const allNormalized = [...combinedInputs].map(([hash]) => normalized.get(hash) ?? priorNormalized.get(hash)!);
  for (const [fund, windows] of Map.groupBy(allNormalized, ({ id }) => id)) {
    assert.ok(requiredBenchmarks.includes(fund), "A prior normalized benchmark is outside the frozen formation.");
    reconstructBenchmarkWindows(windows, calendar, receipt.from, receipt.through, observedAt, combinedSources);
  }
  const source = "Verified archived ETF closes and sponsor distributions";
  const usage = "Reconstructed benchmark levels from original public evidence.";
  const combine = (prior: string | undefined, next: string) => [...new Set([...(prior ? prior.split("\n") : []), next])].join("\n");
  const evidence: CheckpointEvidence = {
    ...previous,
    schemaVersion: 1, quarter: quarter.id, horizon, observedAt: new Date(observedAt).toISOString(),
    decisionManifestSha256, entrySha256,
    ...(input.previous ? { supersedes: { sha256: input.previous.evidenceSha256, reason: "Add verified benchmark observations." } } : {}),
    sources: { ...previous?.sources, wealth: { source: combine(priorMarket?.source, source),
      vintage: priorMarket?.vintage ?? new Date(observedAt).toISOString(),
      method: "raw-closes-with-reconciled-actions", usage: combine(priorMarket?.usage, usage),
      supportingFiles: [...attachments.values()] } },
    benchmarks: previous?.benchmarks ?? [], benchmarkInputs: [...combinedInputs.values()], rows: previous?.rows ?? [],
    ...(previous?.secCollection ? { secCollection: previous.secCollection } : {}),
  };
  return { status: "revised" as const, evidence, attachments: newAttachments };
}
