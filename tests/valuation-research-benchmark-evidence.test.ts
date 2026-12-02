import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { mergeBenchmarkEvidence } from "../scripts/valuation-research-benchmark-evidence.ts";
import { reconstructBenchmarkWindows, type BenchmarkInputs } from "../scripts/valuation-research-benchmark-track.ts";
import { scoreProspectiveCheckpoint, type CheckpointEvidence } from "../scripts/valuation-research-checkpoint.ts";
import { encode, sha256 } from "../scripts/valuation-research-engine-archive.ts";
import { scorePublicCheckpointReplay } from "../scripts/valuation-research-public-checkpoint-replay.ts";
import { ResearchCalendar } from "../scripts/valuation-research-time.ts";

const fixture = JSON.parse(gunzipSync(readFileSync(new URL("./fixtures/public-checkpoint-replay-3.json.gz", import.meta.url))).toString("utf8"));
const calendar = new ResearchCalendar(fixture.calendar.sessions, fixture.calendar.from, fixture.calendar.through);
const { quarter, decisionManifestSha256, entrySha256, now } = fixture.input;
const horizon = 3 as const;

function bundle(variant = false) {
  const files = new Map<string, Buffer>();
  const add = (body: unknown) => {
    const bytes = Buffer.from(encode(body)), hash = sha256(bytes), name = `benchmark-${hash}`;
    files.set(name, bytes);
    return { name, sha256: hash };
  };
  const inputs: BenchmarkInputs[] = [];
  const benchmarkInputs = ["IJR", "MDY", "SPY"].map((id, index) => {
    const source = add({ source: id, kind: "original public data" });
    const input: BenchmarkInputs = { schemaVersion: 1, id, currency: "USD",
      closeBasis: "nominal-regular-session-close", cashBasis: "post-split-share",
      closeSource: "synthetic closes", actionSource: "synthetic distribution history",
      closeSourceSha256s: [source.sha256], actionSourceSha256s: [source.sha256],
      actionCoverage: { from: quarter.decision.date, through: "2030-01-04" },
      closes: fixture.calendar.sessions.map(({ date }: { date: string }, session: number) =>
        ({ session: date, close: 100 + index + session + (variant && id === "SPY" ? 1 : 0) })),
      actions: [{ session: "2028-06-30", cashPerShare: 2 }] };
    inputs.push(input);
    return add(input);
  });
  const inputHashes = new Set(benchmarkInputs.map((pin) => pin.sha256));
  const originalHashes = new Set([...files.keys()].map((name) => name.slice("benchmark-".length)).filter((hash) => !inputHashes.has(hash)));
  const from = quarter.decision.date, through = "2030-01-04";
  const coverage = inputs.map((item) => reconstructBenchmarkWindows([item], calendar, from, through, now, originalHashes).coverage);
  const supportingFiles = [...files].map(([name, bytes]) => ({ name, sha256: sha256(bytes) })).sort((a, b) => a.sha256.localeCompare(b.sha256));
  const receipt = { schemaVersion: 1, from, through, collections: [{ month: "2030-01", collectionSha256: "a".repeat(64) }],
    coverage, benchmarkInputs: benchmarkInputs.toSorted((a, b) => a.sha256.localeCompare(b.sha256)), supportingFiles };
  const packageBytes = Buffer.from(encode(receipt));
  const provenanceBytes = Buffer.from(encode({ schemaVersion: 1, from, through, packageSha256: sha256(packageBytes),
    archives: [{ month: "2030-01", selectionSha256: "b".repeat(64), sha256: "c".repeat(64) }] }));
  return { packageBytes, provenanceBytes, files };
}

function request(variant = false) {
  return { quarter, calendar, horizon, decisionManifestSha256, entrySha256, observedAt: now,
    requiredBenchmarks: ["MDY", "SPY"], ...bundle(variant) };
}

test("benchmark-only evidence scores verified benchmark coverage without inventing stock payoffs", () => {
  const result = mergeBenchmarkEvidence(request());
  assert.equal(result.status, "revised");
  if (result.status !== "revised") return;
  assert.deepEqual(result.evidence.rows, []);
  assert.deepEqual(result.evidence.benchmarks, []);
  const objects = new Map(result.attachments.map(({ sha256: hash, bytes }) => [hash, bytes]));
  const findRetainedRaw = (hash: string) => {
    const bytes = objects.get(hash);
    assert.ok(bytes);
    return bytes;
  };
  const input = { ...fixture.input, calendar, evidence: result.evidence, directory: "",
    retainRaw: sha256, findRetainedRaw };
  const publicResult = scorePublicCheckpointReplay(input);
  const productResult = scoreProspectiveCheckpoint(input);
  for (const result of [publicResult, productResult]) {
    assert.equal(result.rows.find(({ securityId }) => securityId === "parent")?.fromExecution?.status, "unresolved");
    assert.equal(result.rows.find(({ securityId }) => securityId === "unfilled")?.fromExecution?.status, "unfilled");
    assert.equal(result.portfolio?.["mid-shareholder-irr"].observedWeight, 0);
    assert.equal(result.portfolio?.["mid-shareholder-irr"].benchmarkCoverage.broadWeight, 1);
    assert.equal(result.portfolio?.["mid-shareholder-irr"].benchmarkCoverage.sizeWeight, 1);
  }
});

test("a benchmark revision preserves existing SEC, reviewed stock wealth and source evidence", () => {
  const old: CheckpointEvidence = { ...fixture.input.evidence, benchmarks: [],
    sources: { ...fixture.input.evidence.sources, fundamentals: { source: "SEC", vintage: "original filing" } },
    secCollection: { observedAt: fixture.input.evidence.observedAt, issuerStatuses: { observed: 1 }, securitiesAdded: 1 } };
  const evidenceBytes = Buffer.from(encode(old));
  const evidenceSha256 = sha256(evidenceBytes);
  const result = mergeBenchmarkEvidence({ ...request(), previous: { evidenceBytes, evidenceSha256 } });
  assert.equal(result.status, "revised");
  if (result.status !== "revised") return;
  assert.deepEqual(result.evidence.rows, old.rows);
  assert.deepEqual(result.evidence.sources.fundamentals, old.sources.fundamentals);
  assert.deepEqual(result.evidence.secCollection, old.secCollection);
  assert.equal(result.evidence.sources.wealth?.vintage, old.sources.wealth?.vintage);
  assert.ok(result.evidence.sources.wealth?.source.includes(old.sources.wealth!.source));
  assert.ok(result.evidence.sources.wealth?.supportingFiles?.some((pin) => pin.sha256 === old.sources.wealth?.supportingFiles?.[0].sha256));
  assert.deepEqual(result.evidence.supersedes, { sha256: evidenceSha256, reason: "Add verified benchmark observations." });
  const sources = new Map(result.attachments.map(({ sha256: hash, bytes }) => [hash, bytes]));
  for (const [hash, raw] of Object.entries(fixture.objects)) sources.set(hash, Buffer.from(raw as string, "base64"));
  const findRetainedRaw = (hash: string) => {
    const bytes = sources.get(hash);
    assert.ok(bytes);
    return bytes;
  };
  const scored = scorePublicCheckpointReplay({ ...fixture.input, calendar, evidence: result.evidence,
    directory: "", retainRaw: sha256, findRetainedRaw });
  assert.ok(scored.rows.some(({ fromExecution }) => fromExecution?.status === "observed"));
  assert.equal(scored.portfolio?.["mid-shareholder-irr"].benchmarkCoverage.broadWeight, 1);
  const bytes = Buffer.from(encode(result.evidence));
  assert.deepEqual(mergeBenchmarkEvidence({ ...request(), previous: { evidenceBytes: bytes, evidenceSha256: sha256(bytes) } }),
    { status: "unchanged", evidenceSha256: sha256(bytes) });
});

test("missing, altered, immature and conflicting benchmark inputs cannot yield a revision", () => {
  const original = request();
  const noFile = new Map(original.files);
  noFile.delete([...noFile.keys()][0]);
  assert.throws(() => mergeBenchmarkEvidence({ ...original, files: noFile }), /missing or changed/);
  const corrupted = new Map(original.files);
  corrupted.set([...corrupted.keys()][0], Buffer.from("changed"));
  assert.throws(() => mergeBenchmarkEvidence({ ...original, files: corrupted }), /missing or changed/);
  const gap = request();
  const receipt = JSON.parse(gap.packageBytes.toString("utf8"));
  const spyPin = receipt.benchmarkInputs.find(({ name }: { name: string }) =>
    JSON.parse(gap.files.get(name)!.toString("utf8")).id === "SPY");
  const originalSpyHash = spyPin.sha256;
  const spy = JSON.parse(gap.files.get(spyPin.name)!.toString("utf8"));
  spy.closes.splice(1, 1);
  const gapBytes = Buffer.from(encode(spy));
  const gapHash = sha256(gapBytes), gapName = `benchmark-${gapHash}`;
  gap.files.delete(spyPin.name);
  gap.files.set(gapName, gapBytes);
  for (const pin of [...receipt.benchmarkInputs, ...receipt.supportingFiles]) {
    if (pin.sha256 === originalSpyHash) Object.assign(pin, { name: gapName, sha256: gapHash });
  }
  gap.packageBytes = Buffer.from(encode(receipt));
  const provenance = JSON.parse(gap.provenanceBytes.toString("utf8"));
  provenance.packageSha256 = sha256(gap.packageBytes);
  gap.provenanceBytes = Buffer.from(encode(provenance));
  assert.throws(() => mergeBenchmarkEvidence(gap), /cover each registered session exactly once/);
  assert.throws(() => mergeBenchmarkEvidence({ ...original, observedAt: Date.parse("2030-01-04T20:59:00Z") }), /execution-horizon close/);
  const manualBenchmark = Buffer.from(encode(fixture.input.evidence));
  assert.throws(() => mergeBenchmarkEvidence({ ...original,
    previous: { evidenceBytes: manualBenchmark, evidenceSha256: sha256(manualBenchmark) } }), /separately recorded benchmark/);
  assert.throws(() => mergeBenchmarkEvidence({ ...original, entrySha256: "0".repeat(64),
    previous: { evidenceBytes: Buffer.from(encode(fixture.input.evidence)), evidenceSha256: sha256(encode(fixture.input.evidence)) } }),
  /different freeze/);
  const first = mergeBenchmarkEvidence(original);
  assert.equal(first.status, "revised");
  if (first.status !== "revised") return;
  const prior = Buffer.from(encode(first.evidence));
  const objects = new Map(first.attachments.map(({ sha256: hash, bytes }) => [hash, bytes]));
  const readPreviousObject = (hash: string) => {
    const bytes = objects.get(hash);
    assert.ok(bytes);
    return bytes;
  };
  assert.throws(() => mergeBenchmarkEvidence({ ...request(true),
    previous: { evidenceBytes: prior, evidenceSha256: sha256(prior) } }), /prior normalized benchmark input is missing/);
  assert.throws(() => mergeBenchmarkEvidence({ ...request(true),
    previous: { evidenceBytes: prior, evidenceSha256: sha256(prior) }, readPreviousObject }), /Overlapping benchmark windows disagree/);
});
