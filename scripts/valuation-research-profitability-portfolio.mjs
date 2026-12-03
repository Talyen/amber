import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { selectTopFifth } from "./valuation-research-portfolio.ts";

const [command, archivePath, registration, output, frozenPath, freezeReceiptPath, ...extra] = process.argv.slice(2);
assert.ok(archivePath && registration && output && !extra.length && (command === "freeze" && !frozenPath && !freezeReceiptPath ||
  command === "coverage" && frozenPath && freezeReceiptPath),
"Use freeze ARCHIVE REGISTRATION OUTPUT or coverage ARCHIVE REGISTRATION OUTPUT FORECAST_FREEZE FREEZE_RECEIPT.");
const archive = resolve(archivePath);
const research = "research/valuation";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const read = (path) => {
  const bytes = readFileSync(path);
  return { data: JSON.parse(bytes), sha256: sha256(bytes) };
};
const registered = read(registration);
const spec = registered.data;
assert.equal(spec.schemaVersion, 1);
assert.equal(spec.study, "pooled-operating-profitability-payoff-readiness");
assert.equal(read(join(research, "operating-profitability-size-coverage.json")).sha256, spec.formationCoverageSha256);
const runnerSha256 = sha256(readFileSync(new URL(import.meta.url)));
const offline = (script, ...args) => execFileSync(process.execPath,
  ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types", join("scripts", script), ...args],
  { maxBuffer: 8 * 1024 * 1024 });

function ranks(rows, field) {
  let lower = 0;
  const result = new Map();
  for (const [, ties] of [...Map.groupBy(rows, (row) => row[field])].sort(([a], [b]) => a - b)) {
    for (const { securityId } of ties) result.set(securityId, 2 * lower + ties.length);
    lower += ties.length;
  }
  return result;
}

function freeze(scratch) {
  const inputsFile = join(scratch, "formation-inputs.json");
  const baseline = offline("valuation-research-profitability-coverage.mjs", archive, "--formation-inputs", inputsFile);
  assert.equal(sha256(baseline), spec.formationCoverageSha256);
  const source = read(inputsFile);
  assert.deepEqual(source.data.map(({ date }) => date), spec.formations);
  const formations = source.data.map(({ date, rows }) => {
    const metrics = ["fairValueGap", "shareholderIrr", "normalizedCashYield", "cashStatementCandidate", "operatingCashProxy"];
    const eligible = rows.filter((row) => metrics.every((metric) => Number.isFinite(row[metric])));
    assert.equal(new Set(eligible.map(({ issuerId }) => issuerId)).size, eligible.length);
    assert.ok(eligible.length >= spec.minimumPooledIssuers, date);
    const gap = ranks(eligible, "fairValueGap");
    const blended = (metric) => {
      const profitability = ranks(eligible, metric);
      return (row) => (gap.get(row.securityId) + profitability.get(row.securityId)) / 2;
    };
    const strategies = { "cash-profitability-blend": blended("cashStatementCandidate"), "cash-roa-proxy-blend": blended("operatingCashProxy"),
      "fair-value-gap": (row) => row.fairValueGap, "shareholder-irr": (row) => row.shareholderIrr,
      "normalized-cash-yield": (row) => row.normalizedCashYield };
    const ranked = Object.fromEntries(Object.entries(strategies).map(([strategy, score]) => {
      const rowsWithScores = eligible.map((row) => ({ securityId: row.securityId, issuerId: row.issuerId, score: score(row) }));
      const selection = selectTopFifth(rowsWithScores, spec.minimumPooledIssuers);
      return [strategy, selection.intended];
    }));
    const intended = { ...ranked, "eligible-equal-weight": eligible.map(({ securityId }) => ({ securityId, weight: 1 / eligible.length })) };
    return { date, eligible: eligible.map(({ securityId, issuerId, size }) => ({ securityId, issuerId, size })), intended };
  });
  return { schemaVersion: 1, registrationSha256: registered.sha256, runnerSha256, formationInputsSha256: source.sha256, formations };
}

function coverage(scratch) {
  const frozen = read(frozenPath);
  const receipt = read(freezeReceiptPath);
  assert.equal(receipt.data.registrationSha256, registered.sha256);
  assert.equal(receipt.data.freezeSha256, frozen.sha256);
  assert.equal(frozen.data.registrationSha256, registered.sha256);
  assert.equal(frozen.data.runnerSha256, runnerSha256);
  assert.deepEqual(frozen.data.formations.map(({ date }) => date), spec.formations);
  const rawFile = join(scratch, "payoff-statuses.json");
  const historicalReplay = offline("valuation-research-historical-pilot-replay.ts", archive, "--include-cash-exits", "--export-coverage", rawFile);
  assert.equal(sha256(historicalReplay), spec.returnReplaySha256);
  const { data: source, sha256: dispositionsSha256 } = read(rawFile);
  assert.equal(source.formationSha256, spec.returnFormationSha256);
  assert.deepEqual(source.holdingPeriod, spec.returnHoldingPeriod);
  const sourceCounts = Object.fromEntries(["observed", "bounded", "unbounded"].map((status) => [status, source.positions.filter((row) => row.status === status).length]));
  const original = JSON.parse(historicalReplay);
  assert.equal(sourceCounts.observed, original.observed);
  assert.equal(sourceCounts.bounded, original.bounded);
  const dispositions = new Map(source.positions.map((row) => [row.securityId, row]));
  assert.equal(dispositions.size, source.positions.length);
  const formations = frozen.data.formations.map(({ date, eligible, intended }) => {
    const bySecurity = new Map(eligible.map((row) => [row.securityId, row]));
    const sizeCounts = (orders) => Object.fromEntries(["large", "mid", "small"].map((size) =>
      [size, orders.filter(({ securityId }) => bySecurity.get(securityId).size === size).length]));
    const result = { date, eligibleIssuers: eligible.length, eligibleBySize: sizeCounts(eligible),
      portfolios: Object.fromEntries(Object.entries(intended).map(([strategy, orders]) => [strategy, { positions: orders.length, bySize: sizeCounts(orders) }])) };
    if (date !== spec.returnFormationDate) return { ...result, payoffCoverage: null };
    const status = (securityId) => {
      const original = dispositions.get(securityId);
      const position = bySecurity.get(securityId);
      if (original) assert.ok(original.issuerId === position.issuerId && original.size === position.size);
      return original?.status ?? "unbounded";
    };
    const weightBy = (orders) => Object.fromEntries(["observed", "bounded", "unbounded"].map((category) => {
      const selected = orders.filter(({ securityId }) => status(securityId) === category);
      return [category, { positions: selected.length, weight: selected.reduce((sum, { weight }) => sum + weight, 0) }];
    }));
    const candidateWeights = new Map(intended["cash-profitability-blend"].map(({ securityId, weight }) => [securityId, weight]));
    const comparisons = Object.fromEntries(Object.entries(intended).filter(([reference]) => reference !== "cash-profitability-blend")
      .map(([reference, orders]) => {
        const weights = new Map(orders.map(({ securityId, weight }) => [securityId, weight]));
        const different = [...new Set([...candidateWeights.keys(), ...weights.keys()])].flatMap((securityId) => {
          const difference = (candidateWeights.get(securityId) ?? 0) - (weights.get(securityId) ?? 0);
          return difference === 0 ? [] : [{ securityId, difference }];
        });
        const absoluteWeights = (sign) => weightBy(different.filter(({ difference }) => Math.sign(difference) === sign)
          .map(({ securityId, difference }) => ({ securityId, weight: Math.abs(difference) })));
        return [reference, { candidateExcessWeight: absoluteWeights(1), referenceExcessWeight: absoluteWeights(-1) }];
      }));
    return { ...result, payoffCoverage: { holdingPeriod: source.holdingPeriod,
      portfolios: Object.fromEntries(Object.entries(intended).map(([strategy, orders]) => [strategy, weightBy(orders)])), comparisons,
      eligibleOutsideReturnArchive: eligible.filter(({ securityId }) => !dispositions.has(securityId)).length } };
  });
  return { schemaVersion: 1, registrationSha256: registered.sha256, runnerSha256, forecastFreezeSha256: frozen.sha256,
    freezeReceiptSha256: receipt.sha256, returnReplaySha256: spec.returnReplaySha256, dispositionsSha256, formations };
}

const scratch = mkdtempSync(join(tmpdir(), "amber-profitability-portfolio-"));
try {
  const report = command === "freeze" ? freeze(scratch) : coverage(scratch);
  writeFileSync(output, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
