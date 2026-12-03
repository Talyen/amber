import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { PilotDecision, scoreFrozenPilot } from "./valuation-research-outcomes.ts";
import type { PortfolioSelection } from "./valuation-research-portfolio.ts";

type Archive = { objectSha256: string; rawSha256: string };
type PilotDecisionRow = PilotDecision & { datedSic: number | null };
type OutcomeEvidence = {
  decisionManifestSha256: string;
  rows: { securityId: string; documentedBounds?: { lowerNetGrowth: number; upperNetGrowth: number; source: string } }[];
};

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const parse = <T>(bytes: Buffer) => JSON.parse(bytes.toString("utf8")) as T;

export function readPilotReturnArchive(root: string, store: string) {
  const decisionBytes = readFileSync(join(root, "decision-v2", "manifest.json"));
  const manifest = parse<{ originalHoldings: number; artifacts: Record<string, string> }>(decisionBytes);
  const wealthReceipt = readFileSync(join(root, "alphabet-classes-wealth-receipt.json"));
  const { archives, decisionManifestSha256 } = parse<{ archives: { evidence: Archive; score: Archive }; decisionManifestSha256: string }>(wealthReceipt);
  assert.equal(hash(decisionBytes), decisionManifestSha256);
  const readDecision = (name: string) => {
    const bytes = readFileSync(join(root, "decision-v2", name));
    assert.equal(hash(bytes), manifest.artifacts[name]);
    return bytes;
  };
  const readObject = (ref: Archive) => {
    assert.match(ref.objectSha256, /^[a-f0-9]{64}$/);
    const compressed = readFileSync(join(store, ref.objectSha256));
    assert.equal(hash(compressed), ref.objectSha256);
    const raw = gunzipSync(compressed);
    assert.equal(hash(raw), ref.rawSha256);
    return raw;
  };
  const score = parse<ReturnType<typeof scoreFrozenPilot>>(readObject(archives.score));
  const evidence = parse<OutcomeEvidence>(readObject(archives.evidence));
  assert.equal(score.decisionManifestSha256, decisionManifestSha256);
  assert.equal(evidence.decisionManifestSha256, decisionManifestSha256);
  assert.equal(score.outcomeSha256, archives.evidence.rawSha256);
  const results = new Map(score.rows.map((row) => [row.securityId, row]));
  const decisions = readDecision("decisions.jsonl").toString("utf8").trimEnd().split("\n")
    .map((line) => JSON.parse(line) as PilotDecisionRow);
  assert.equal(results.size, score.rows.length);
  assert.equal(results.size, manifest.originalHoldings);
  assert.equal(new Set(decisions.map(({ securityId }) => securityId)).size, manifest.originalHoldings);
  assert.equal(decisions.length, manifest.originalHoldings);
  for (const row of decisions) {
    const outcome = results.get(row.securityId);
    assert.ok(outcome && row.issuerId === outcome.issuerId && row.route === outcome.route && row.lens === outcome.lens);
  }
  return { score, decisions, results, evidence, portfolios: parse<Record<string, PortfolioSelection>>(readDecision("portfolios.json")),
    originalHoldings: manifest.originalHoldings, pins: { decisionManifestSha256, wealthReceiptSha256: hash(wealthReceipt),
      score: archives.score, outcomeEvidenceSha256: score.outcomeSha256 } };
}
