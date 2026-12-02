import { encode } from "./valuation-research-engine-archive.ts";
import type { CheckpointEvidence } from "./valuation-research-public-checkpoint-replay.ts";

const digest = /^[a-f0-9]{64}$/;

/** Inspect only content-addressed, scorer-produced metadata for a completed window. */
export function hasHostedBenchmarkWindow(evidence: CheckpointEvidence, result: {
  benchmarkReconstruction?: { id: string; from: string; through: string; sessions: number;
    inputSha256?: string; inputSha256s?: string[] }[];
}, expected: { captureSha256: string; from: string; through: string; benchmarks?: readonly string[] }) {
  const marker = evidence.hostedBenchmark;
  if (!marker || marker.captureSha256 !== expected.captureSha256 || marker.from !== expected.from || marker.through !== expected.through ||
      !digest.test(marker.packageSha256) || !digest.test(marker.provenanceSha256) || !Array.isArray(marker.benchmarks) ||
      !marker.benchmarks.length || marker.benchmarks.some((fund) => !["IJR", "MDY", "SPY"].includes(fund)) ||
      new Set(marker.benchmarks).size !== marker.benchmarks.length ||
      expected.benchmarks && encode(marker.benchmarks) !== encode(expected.benchmarks)) return false;
  const supporting = evidence.sources.wealth?.supportingFiles ?? [];
  if (![marker.packageSha256, marker.provenanceSha256].every((hash) =>
    supporting.some((pin) => pin.sha256 === hash && pin.name === `benchmark-proof-${hash}`))) return false;
  const inputs = (evidence.benchmarkInputs ?? []).map(({ sha256 }) => sha256).sort();
  if (!inputs.length || !Array.isArray(marker.inputSha256s) || encode(inputs) !== encode(marker.inputSha256s)) return false;
  const reconstructions = result.benchmarkReconstruction ?? [];
  if (encode(reconstructions.map(({ id }) => id).sort()) !== encode([...marker.benchmarks].sort()) ||
      reconstructions.some(({ from, through, sessions }) => from !== expected.from || through !== expected.through ||
        !Number.isSafeInteger(sessions) || sessions < 2)) return false;
  const pins = reconstructions.flatMap(({ inputSha256, inputSha256s }) =>
    inputSha256s ?? (inputSha256 ? [inputSha256] : [])).sort();
  return encode(pins) === encode(inputs);
}
