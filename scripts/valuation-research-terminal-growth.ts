import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { resolveLiveValuationInput } from "../src/data/live-valuation-inputs.ts";
import {
  evaluateBaseCaseValuation, evaluateValuationSnapshot, scenarioPresetAssumptions,
  type CompanySnapshot, type ScenarioAssumptions,
} from "../src/lib/finance.ts";
import { captureEngine, sha256 } from "./valuation-research-engine-archive.ts";
import { selectTopFifth, type PortfolioSelection } from "./valuation-research-portfolio.ts";

const snapshot = "research/valuation/snapshots/snapshot-0";
const manifestSha256 = "3d94064bad0a12f4edc20aa3c44cdce185e5708b841dab4aafe0fa18087a31e9";
const historicalPortfolioSha256 = "90f9f36da14f8845874c18eee9256e2b2b7199ceba0359d53032b7c8ddd0d72b";
const objects = ".valuation-backtest/snapshots/objects";
type Baseline = {
  securityId: string;
  issuerId: string;
  checkout: {
    route: string | null;
    assumptions: ScenarioAssumptions;
    fairValue: number | null;
    fairValueUpsidePct: number | null;
    shareholderIrrPct: number | null;
    irrPct: number | null;
    withheldReason: string | null;
  } | null;
};
type ArchivedSelection = {
  eligible: Array<{ securityId: string; score: number }>;
  intended: PortfolioSelection["intended"];
};

function readPinned(path: string, digest: string) {
  const bytes = readFileSync(path);
  assert.equal(sha256(bytes), digest, path);
  return bytes.toString("utf8");
}

const manifest = JSON.parse(readPinned(resolve(snapshot, "manifest.json"), manifestSha256)) as {
  createdAt: string;
  rows: number;
  inputs: { sha256: string };
  artifacts: Record<string, string>;
};
const { companies } = JSON.parse(readPinned(resolve(objects, manifest.inputs.sha256), manifest.inputs.sha256)) as {
  companies: CompanySnapshot[];
};
const baselines = readPinned(resolve(snapshot, "forecasts.jsonl"), manifest.artifacts["forecasts.jsonl"])
  .trimEnd().split("\n").map((line) => JSON.parse(line) as Baseline);
const recordedPortfolios = JSON.parse(readPinned(resolve(snapshot, "portfolios.json"), manifest.artifacts["portfolios.json"])) as {
  checkoutFairValueGap: ArchivedSelection;
  checkoutShareholderReturn: ArchivedSelection;
};
assert.equal(companies.length, manifest.rows);
assert.equal(baselines.length, manifest.rows);
const companyBySecurity = new Map(companies.map((raw) => [`${raw.exchange}:${raw.ticker}:${raw.cik}`, raw]));
assert.equal(companyBySecurity.size, manifest.rows);
const now = Date.parse(manifest.createdAt);

const rows = baselines.map(({ securityId, issuerId, checkout }) => {
  const raw = companyBySecurity.get(securityId);
  assert.ok(raw, securityId);
  companyBySecurity.delete(securityId);
  const referenceGap = checkout?.fairValueUpsidePct ?? null;
  const referenceReturn = checkout?.assumptions.lens === "pe" || checkout?.assumptions.lens === "ffo"
    ? checkout.irrPct : checkout?.shareholderIrrPct ?? null;
  const row = { securityId, issuerId, referenceGap, referenceReturn, gap: referenceGap, shareholderReturn: referenceReturn,
    referenceFairValue: checkout?.fairValue ?? null, fairValue: checkout?.fairValue ?? null,
    operatingFcf: false, growthMismatch: false, multipleChanged: false };
  if (!checkout) {
    assert.equal(raw.annuals.length, 0, securityId);
    return row;
  }
  const company = resolveLiveValuationInput(raw);
  const { route, basis, defaults, base } = evaluateValuationSnapshot(company, now);
  const assumptions = scenarioPresetAssumptions(defaults.defaultLens, defaults, "base");
  const normalizeZero = (value: ScenarioAssumptions) => ({ ...value, revGrowth: value.revGrowth || 0 });
  assert.equal(route, checkout.route, securityId);
  assert.deepEqual(normalizeZero(assumptions), normalizeZero(checkout.assumptions), securityId);
  assert.deepEqual([
    base.valuation?.fairValue ?? null, base.valuation?.upsidePct ?? null, base.issue,
    base.projection?.irrPct ?? null, base.projection?.shareholderIrrPct ?? null,
  ], [checkout.fairValue, checkout.fairValueUpsidePct, checkout.withheldReason, checkout.irrPct, checkout.shareholderIrrPct],
  securityId);
  row.operatingFcf = route === "operating" && defaults.defaultLens === "fcf" && base.valuation !== null;
  if (!row.operatingFcf || !base.projection || !basis.model ||
      base.projection.terminalGrowthPct === basis.model.steadyGrowth) return row;

  // The year-five FCF is already net of reinvestment. Keep the incumbent
  // rounding and floor while substituting the growth rate used by the glidepath.
  const growth = base.projection.terminalGrowthPct / 100;
  const hurdle = basis.model.hurdle / 100;
  assert.ok(growth < hurdle && growth > -1, securityId);
  const multiple = Math.max(5, Math.round(10 * (1 + growth) / (hurdle - growth)) / 10);
  const candidate = evaluateBaseCaseValuation(company, basis, {
    ...defaults, byLens: { ...defaults.byLens, fcf: { ...defaults.byLens.fcf, multiple } },
  });
  if (candidate.projection) {
    assert.deepEqual(candidate.projection.annualForecasts, base.projection.annualForecasts, securityId);
    assert.equal(candidate.projection.terminalGrowthPct, base.projection.terminalGrowthPct, securityId);
  }
  return { ...row, growthMismatch: true, multipleChanged: multiple !== assumptions.exitMultiple,
    gap: candidate.valuation?.upsidePct ?? null, fairValue: candidate.valuation?.fairValue ?? null,
    shareholderReturn: candidate.projection?.shareholderIrrPct ?? null };
});
assert.equal(companyBySecurity.size, 0);

function portfolio(before: "referenceGap" | "referenceReturn", after: "gap" | "shareholderReturn", archived: ArchivedSelection) {
  const select = (field: typeof before | typeof after) => selectTopFifth(rows.map((row) => ({
    securityId: row.securityId, issuerId: row.issuerId, score: row[field],
  })));
  const reference = select(before);
  assert.equal(reference.eligible.length, archived.eligible.length, before);
  reference.eligible.forEach(({ securityId, score }, index) =>
    assert.deepEqual({ securityId, score }, archived.eligible[index], before));
  assert.deepEqual(reference.intended, archived.intended, before);
  const candidate = select(after);
  const referenceWeights = new Map(reference.intended.map(({ securityId, weight }) => [securityId, weight]));
  const candidateWeights = new Map(candidate.intended.map(({ securityId, weight }) => [securityId, weight]));
  const weightRetained = candidate.intended.reduce((sum, { securityId, weight }) =>
    sum + Math.min(weight, referenceWeights.get(securityId) ?? 0), 0);
  return {
    eligible: { reference: reference.eligible.length, candidate: candidate.eligible.length },
    selected: { reference: reference.intended.length, candidate: candidate.intended.length },
    changedPositions: rows.filter(({ securityId }) => referenceWeights.has(securityId) !== candidateWeights.has(securityId)).length,
    weightReallocatedPct: Number((100 * Math.max(0, 1 - weightRetained)).toFixed(10)),
  };
}

const pairedMoves = rows.flatMap(({ referenceGap, gap }) => referenceGap === null || gap === null || gap === referenceGap
  ? [] : [Math.abs(gap - referenceGap)]).sort((a, b) => a - b);
const p90Move = pairedMoves[Math.ceil(0.9 * pairedMoves.length) - 1] ?? null;
const engine = captureEngine("src", ["lib/finance.ts", "data/live-valuation-inputs.ts"]);
const { formations } = JSON.parse(readPinned(
  "research/valuation/market-expansion-portfolio-receipt.json", historicalPortfolioSha256,
)) as { formations: Array<{ id: string; decisionAt: string; decisionRowsSha256: string; originalHoldings: number }> };
const historicalCoverage = formations.map(({ id, decisionAt, decisionRowsSha256, originalHoldings }) => {
  const decisions = readPinned(resolve(objects, decisionRowsSha256), decisionRowsSha256)
    .trimEnd().split("\n").map((line) => JSON.parse(line) as {
      decisionAt: string;
      issuerId: string | null;
      route: string | null;
      lens: string | null;
      assumptions?: ScenarioAssumptions;
      forecast?: { fairValue: number | null };
    });
  assert.equal(decisions.length, originalHoldings, id);
  assert.ok(decisions.every((row) => Date.parse(row.decisionAt) === Date.parse(decisionAt)), id);
  const operating = decisions.filter((row) => row.route === "operating" && row.lens === "fcf" &&
    row.issuerId && row.forecast?.fairValue != null);
  const declining = operating.filter(({ assumptions }) => assumptions && assumptions.revGrowth < 0);
  return {
    id, decisionAt, decisionRowsSha256, operatingFcfSecurities: operating.length,
    issuersEligibleForChange: new Set(declining.map(({ issuerId }) => issuerId)).size,
  };
});
console.log(JSON.stringify({
  schemaVersion: 1, mode: "formation-only terminal growth sensitivity", runtime: process.version, manifestSha256,
  runnerSha256: sha256(readFileSync(new URL(import.meta.url))),
  rankerSha256: sha256(readFileSync(new URL("./valuation-research-portfolio.ts", import.meta.url))),
  engineSources: engine.files,
  asOf: manifest.createdAt, securities: rows.length,
  fairValueEstimates: { reference: rows.filter((row) => row.referenceFairValue !== null).length,
    candidate: rows.filter((row) => row.fairValue !== null).length },
  operatingFcfEstimates: rows.filter((row) => row.operatingFcf).length,
  differingGrowthRates: rows.filter((row) => row.growthMismatch).length,
  multiplesChanged: rows.filter((row) => row.multipleChanged).length,
  fairValuesChanged: rows.filter(({ fairValue, referenceFairValue }) => fairValue !== referenceFairValue).length,
  pairedFairValueGapMovesPctPoints: {
    count: pairedMoves.length, p90: p90Move === null ? null : Number(p90Move.toFixed(1)),
    max: pairedMoves.length ? Number(pairedMoves.at(-1)!.toFixed(1)) : null,
  },
  portfolios: {
    fairValueGap: portfolio("referenceGap", "gap", recordedPortfolios.checkoutFairValueGap),
    shareholderReturn: portfolio("referenceReturn", "shareholderReturn", recordedPortfolios.checkoutShareholderReturn),
  },
  historicalPortfolioSha256, historicalCoverage,
}, null, 2));
