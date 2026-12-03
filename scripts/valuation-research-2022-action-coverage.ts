import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { archivedPriceActionBasis } from "./valuation-research-fair-value-window-score.ts";

type Candidate = { securityId: string; marchFundWeightPct: string; juneMarksAgree: boolean };
type WealthRow = NonNullable<Parameters<typeof archivedPriceActionBasis>[0]>;

const [candidatePath, actionPath, ...extra] = process.argv.slice(2);
assert.ok(candidatePath && actionPath && !extra.length, "Supply the June 2022 formation candidates and recorded June 2020 action archive.");
const research = new URL("../research/valuation/", import.meta.url);
const readiness = JSON.parse(readFileSync(new URL("fair-value-later-formation-readiness.json", research), "utf8")) as {
  june2022: { candidateObjectSha256: string };
};
const candidate = readFileSync(candidatePath);
assert.equal(sha256(candidate), readiness.june2022.candidateObjectSha256);
const { formation, rows } = JSON.parse(candidate.toString()) as { formation: string; rows: Candidate[] };
assert.equal(formation, "2022-06-30");
assert.equal(new Set(rows.map(({ securityId }) => securityId)).size, rows.length);
const through = "2025-06-30";

const receiptBytes = readFileSync(new URL("pilots/spy-2020q2/final-control-wealth-receipt.json", research));
assert.equal(sha256(receiptBytes), "c7c398bacccde6c288eccd3a17183ded25e1b59c1c66b1fa1990af2ed749164e");
const receipt = JSON.parse(receiptBytes.toString()) as { decisionManifestSha256: string;
  archives: { evidence: { objectSha256: string; rawSha256: string } } };
const archived = readFileSync(actionPath);
assert.equal(sha256(archived), receipt.archives.evidence.objectSha256);
const evidenceBytes = gunzipSync(archived);
assert.equal(sha256(evidenceBytes), receipt.archives.evidence.rawSha256);
const evidence = JSON.parse(evidenceBytes.toString()) as { decisionManifestSha256: string; rows: WealthRow[] };
assert.equal(evidence.decisionManifestSha256, receipt.decisionManifestSha256);
const bySecurity = new Map(evidence.rows.map((row) => [row.securityId, row]));
assert.equal(bySecurity.size, evidence.rows.length);

const resolved = rows.map((row) => {
  const basis = archivedPriceActionBasis(bySecurity.get(row.securityId), row.securityId, formation, through);
  const weight = Number(row.marchFundWeightPct);
  assert.ok(Number.isFinite(weight) && weight > 0);
  return { weight, juneMarksAgree: row.juneMarksAgree, qualifiedActionPath: basis.factor !== null, split: basis.split,
    disposition: basis.reason };
});
const totals = (sample: typeof resolved) => ({ candidates: sample.length,
  marchFundWeightPct: sample.reduce((sum, row) => sum + row.weight, 0) });
const summarize = (sample: typeof resolved) => ({
  originalRoster: totals(sample),
  bothFormationMarksAndActionProof: totals(sample.filter((row) => row.juneMarksAgree && row.qualifiedActionPath)),
  bothFormationMarksAndVerifiedSplit: totals(sample.filter((row) => row.juneMarksAgree && row.qualifiedActionPath && row.split)),
  actionDispositions: Object.fromEntries([...Map.groupBy(sample, (row) => row.disposition)].sort(([a], [b]) => a.localeCompare(b))
    .map(([disposition, group]) => [disposition, totals(group)])),
});
console.log(JSON.stringify({ schemaVersion: 1, role: "development-action-coverage-formation-screen", formation, through,
  candidateObjectSha256: sha256(candidate), priorActionArchiveSha256: sha256(archived),
  all: summarize(resolved), top100: summarize(resolved.slice(0, 100)), top25: summarize(resolved.slice(0, 25)),
  limitation: "Weights are the earlier fund's weights. The screen checks the existing original-class action paths and formation marks. Financial eligibility, issuer-level cap weights and a qualified terminal price comparison are separate from this screen." }, null, 2));
