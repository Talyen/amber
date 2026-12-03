import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formationCashConversion } from "./valuation-research-cash-conversion.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { deriveFundamentalForecasts } from "./valuation-research-fundamentals.ts";
import { summarizeErrors } from "./valuation-research-outcomes.ts";

const [command, archive, output, freezePath, receiptPath] = process.argv.slice(2);
assert.ok(archive && output && (command === "freeze" ? !freezePath && !receiptPath : command === "score" && freezePath && receiptPath),
  "Use freeze ARCHIVE OUTPUT or score ARCHIVE OUTPUT FORECAST_FREEZE FREEZE_RECEIPT.");
const metadata = "research/valuation";
const priorName = "operating-cfo-starting-margin";
const read = (path) => {
  const bytes = readFileSync(path);
  return { data: JSON.parse(bytes), sha256: sha256(bytes) };
};
const spec = read(join(metadata, "operating-income-starting-margin-registration.json"));
assert.equal(spec.data.trial, "operating-fcf-starting-margin-operating-income-smoothing");
assert.equal(spec.data.schemaVersion, 1);
assert.ok(Date.parse(spec.data.registeredAt) <= Date.now());
const priorPolicy = read(join(metadata, `${priorName}-registration.json`));
const priorReceipt = read(join(metadata, `${priorName}-freeze.json`));
assert.equal(priorPolicy.sha256, spec.data.sourceSha256[`${priorName}-registration.json`]);
assert.equal(priorReceipt.sha256, spec.data.sourceSha256[`${priorName}-freeze.json`]);
assert.equal(priorReceipt.data.registrationSha256, priorPolicy.sha256);
const priorForecasts = read(join(archive, priorName, "forecasts.json"));
assert.equal(priorForecasts.sha256, priorReceipt.data.freezeSha256);
const { horizons, primaryHorizon, gate } = priorPolicy.data;
assert.deepEqual(spec.data.cohorts, priorPolicy.data.cohorts);
assert.deepEqual(spec.data.horizons, horizons);
assert.equal(spec.data.primaryHorizon, primaryHorizon);
assert.deepEqual(spec.data.gate, gate);
const yearKeys = { 1: "oneYear", 3: "threeYears" };
const runnerSha256 = sha256(readFileSync(new URL(import.meta.url)));
const supportSha256 = Object.fromEntries(["cash-conversion", "fundamentals", "outcomes"].map((name) => {
  const path = `scripts/valuation-research-${name}.ts`;
  return [path, sha256(readFileSync(path))];
}));

function startingRate(annuals, anchor, decision) {
  const current = annuals.at(-1);
  const history = annuals.filter(({ fiscalYear }) => fiscalYear !== "TTM").slice(-3);
  const complete = ({ revenue, operatingCashFlow, capex, sbc }) => revenue > 0 &&
    [revenue, operatingCashFlow, capex, sbc].every(Number.isFinite);
  if (!current || !complete(current) || history.length !== 3 || !history.every(complete) ||
      history.slice(1).some(({ periodEndDate }, index) => {
        const gap = (Date.parse(periodEndDate) - Date.parse(history[index].periodEndDate)) / 86_400_000;
        return !(gap >= 330 && gap <= 400);
      })) return null;
  const formation = formationCashConversion(current, anchor, decision);
  const annual = history.map((basis) => formationCashConversion(basis,
    { fiscalPeriod: "FY", periodEnd: basis.periodEndDate, revenue: basis.revenue }, decision));
  if (formation.status !== "matched" || annual.some(({ status }) => status !== "matched")) return null;
  const annualIncomeRates = annual.map(({ operatingIncome }, index) => operatingIncome / history[index].revenue);
  const normalizedIncomeRate = annualIncomeRates.toSorted((a, b) => a - b)[1];
  const currentResidual = (formation.operatingCashFlow - formation.operatingIncome) / anchor.revenue;
  return { current, normalizedIncomeRate, currentResidual };
}

function freeze() {
  const clampStart = (rate) => Math.max(-0.15, Math.min(0.60, rate));
  const cohorts = priorPolicy.data.cohorts.map(({ date, size, source, forecastSha256 }) => {
    const directory = join(archive, source);
    const frozen = read(join(directory, "fundamental-forecasts.json"));
    assert.equal(frozen.sha256, forecastSha256);
    const manifest = read(join(directory, "manifest.json"));
    assert.equal(manifest.sha256, frozen.data.decisionManifestSha256);
    assert.equal(manifest.data.decisionAt.slice(0, 10), date);
    const decision = { date, closeAt: manifest.data.decisionAt };
    const evidencePath = join(directory, "evidence.jsonl");
    const bytes = readFileSync(evidencePath);
    assert.equal(sha256(bytes), frozen.data.formationEvidenceSha256);
    const evidence = new Map(bytes.toString().trim().split("\n").map((line) => JSON.parse(line))
      .map(({ securityId, annuals }) => [securityId, annuals]));
    const prior = priorForecasts.data.cohorts.find((row) => row.date === date && row.size === size);
    assert.equal(prior.forecastSha256, forecastSha256);
    const baseline = new Map(prior.rows.map((row) => [row.securityId, row]));
    const projectionSteps = new Map();
    const policy = join(directory, "fundamental-policy.json");
    const replay = deriveFundamentalForecasts(directory, evidencePath, existsSync(policy) ? policy : join(directory, "format-policy.json"),
      (id, horizon, step) => projectionSteps.set(`${id}:${horizon}`, step));
    assert.equal(replay.sourceSha256["src/lib/finance.ts"], priorPolicy.data.financeSha256);
    const rows = replay.rows.flatMap(({ securityId, issuerId, anchor, paths }) => {
      const base = baseline.get(securityId);
      if (!base) return [];
      assert.equal(base.issuerId, issuerId);
      assert.equal(base.scale, anchor.revenuePerShare);
      const rate = startingRate(evidence.get(securityId), anchor, decision);
      if (!rate) return [];
      const { current, normalizedIncomeRate, currentResidual } = rate;
      const cashForecasts = base.cashForecasts.map(({ horizon, candidate: aggregateCfoSmoothing, ...controls }) => {
        const step = projectionSteps.get(`${securityId}:${horizon}`);
        const originalPath = paths.find((path) => path.horizon === horizon);
        assert.ok(originalPath);
        assert.equal(controls.incumbent, originalPath.forecastCash);
        assert.equal(controls.persistence, originalPath.persistenceCash);
        assert.equal(controls.normalized, originalPath.normalizedCash);
        assert.ok(Number.isFinite(step.revenueBase) && step.dilutedShares > 0 && Number.isFinite(step.afterTaxInterest));
        assert.equal(step.revenueBase, originalPath.forecastRevenue);
        assert.equal(current.revenue, anchor.revenue);
        const otherMargin = (step.afterTaxInterest - current.capex - current.sbc) / current.revenue;
        const original = clampStart(current.operatingCashFlow / current.revenue + otherMargin);
        const adjusted = clampStart(normalizedIncomeRate + currentResidual + otherMargin);
        const shift = (adjusted - original) * (1 - horizon / 5);
        return { horizon, ...controls, aggregateCfoSmoothing, candidate: controls.incumbent + shift * step.revenueBase / step.dilutedShares };
      });
      return [{ securityId, issuerId, scale: base.scale, cashForecasts }];
    });
    assert.equal(rows.length, new Set(rows.map(({ issuerId }) => issuerId)).size);
    return { date, size, forecastSha256, previousTrialForecasts: baseline.size, rows };
  });
  for (const cohort of cohorts) {
    assert.ok(cohort.rows.length >= gate.minimumMatchedBySize,
      `Formation coverage falls below the preregistered floor: ${cohort.date}/${cohort.size}`);
  }
  for (const date of new Set(cohorts.map((cohort) => cohort.date))) {
    const formation = cohorts.filter((cohort) => cohort.date === date);
    assert.equal(formation.length, 3, `Expected three size bands for ${date}`);
    const rows = formation.flatMap((cohort) => cohort.rows);
    assert.equal(new Set(rows.map((row) => row.issuerId)).size, rows.length, `Repeated issuer in ${date}`);
    const changed = rows.filter((row) => row.cashForecasts.some((step) =>
      Math.abs(step.candidate - step.incumbent) > 1e-12)).length;
    assert.ok(changed >= gate.minimumChanged, `Too few changed forecasts in ${date}`);
    for (const row of rows) {
      assert.ok(row.scale > 0 && Number.isFinite(row.scale));
      assert.deepEqual(row.cashForecasts.map(({ horizon }) => horizon), horizons);
      for (const step of row.cashForecasts) {
        assert.ok([step.incumbent, step.persistence, step.normalized, step.candidate].every(Number.isFinite));
      }
    }
  }
  return { schemaVersion: 1, registrationSha256: spec.sha256, runnerSha256, supportSha256, cohorts };
}

const methods = ["incumbent", "persistence", "normalized", "aggregateCfoSmoothing", "candidate"];
const controls = ["persistence", "normalized"];
const references = ["incumbent", ...controls];

function summary(rows) {
  assert.ok(rows.length > 0);
  const metrics = Object.fromEntries(methods.map((method) => {
    const errors = rows.map(({ errors }) => errors[method]);
    const absolute = errors.map(Math.abs).toSorted((a, b) => a - b);
    return [method, { ...summarizeErrors(errors.map((forecast) => ({ forecast, actual: 0 }))),
      p90PctPoints: absolute[Math.ceil(0.9 * absolute.length) - 1] }];
  }));
  return { issuers: rows.length, changed: rows.filter(({ changed }) => changed).length, metrics };
}

function score() {
  const frozen = read(freezePath);
  const receipt = read(receiptPath);
  assert.equal(receipt.data.freezeSha256, frozen.sha256);
  assert.equal(receipt.data.registrationSha256, spec.sha256);
  assert.ok(Date.parse(receipt.data.frozenAt) >= Date.parse(spec.data.registeredAt) && Date.parse(receipt.data.frozenAt) <= Date.now());
  assert.deepEqual(frozen.data, freeze());
  for (const [name, digest] of Object.entries(spec.data.sourceSha256)) {
    assert.equal(read(join(metadata, name)).sha256, digest);
  }
  const actuals = JSON.parse(execFileSync(process.execPath,
    ["scripts/valuation-research-size-date-comparison.mjs", archive, "--export-expanded-trial-actuals"], { maxBuffer: 4 * 1024 * 1024 }));
  assert.equal(actuals.comparisonSha256, priorPolicy.data.comparisonSha256);
  const formations = actuals.cohorts.map(({ date, rows: bySize }) => ({ date, horizons: horizons.map((horizon) => {
    const sizes = Object.fromEntries(Object.entries(bySize).map(([size, outcomes]) => {
      const cohort = frozen.data.cohorts.find((row) => row.date === date && row.size === size);
      const forecasts = new Map(cohort.rows.map((row) => [row.issuerId, row]));
      const matched = outcomes[yearKeys[horizon]].flatMap((observed) => {
        const row = forecasts.get(observed.issuerId);
        if (!row) return [];
        assert.equal(row.securityId, observed.securityId);
        const forecast = row.cashForecasts.find((step) => step.horizon === horizon);
        const errors = Object.fromEntries(methods.map((method) => [method, (forecast[method] - observed.actualCash) * 100 / row.scale]));
        assert.ok(references.every((method) => Math.abs(Math.abs(errors[method]) - observed[method]) < 1e-10));
        return [{ issuerId: row.issuerId, changed: Math.abs(forecast.candidate - forecast.incumbent) > 1e-12, errors }];
      });
      return [size, matched];
    }));
    const all = Object.values(sizes).flat();
    assert.equal(new Set(all.map(({ issuerId }) => issuerId)).size, all.length);
    const bySizeSummary = Object.fromEntries(Object.entries(sizes).map(([size, rows]) => [size, summary(rows)]));
    const pooled = summary(all);
    const gain = ({ errors }) => Math.abs(errors.incumbent) - Math.abs(errors.candidate);
    const largest = all.reduce((best, row) => gain(best) >= gain(row) ? best : row);
    const withoutLargestGain = summary(all.filter((row) => row !== largest));
    const { candidate, incumbent } = pooled.metrics;
    return { horizon, pooled, bySize: bySizeSummary, withoutLargestGain, gates: {
      minimumMatchedBySize: Object.values(bySizeSummary).every(({ issuers }) => issuers >= gate.minimumMatchedBySize),
      minimumChanged: pooled.changed >= gate.minimumChanged,
      incumbentImprovement: incumbent.maePctPoints - candidate.maePctPoints >= gate.minimumIncumbentMaeImprovement,
      beatsBothControls: controls.every((method) => candidate.maePctPoints < pooled.metrics[method].maePctPoints),
      maximumIncumbentRegressionBySize: Object.values(bySizeSummary).every(({ metrics }) =>
        metrics.candidate.maePctPoints - metrics.incumbent.maePctPoints <= gate.maximumSizeMaeRegression),
      tail: candidate.p90PctPoints - incumbent.p90PctPoints <= gate.maximumP90Regression,
      medianBias: Math.abs(candidate.signedMedianPctPoints) - Math.abs(incumbent.signedMedianPctPoints) <= gate.maximumAbsoluteMedianBiasRegression,
      beatsReferencesWithoutLargestGain: references.every((method) =>
        withoutLargestGain.metrics.candidate.maePctPoints < withoutLargestGain.metrics[method].maePctPoints),
    } };
  }) }));
  const pass = formations.every(({ horizons: rows }) => Object.values(rows.find(({ horizon }) => horizon === primaryHorizon).gates).every(Boolean));
  return { schemaVersion: 1, registrationSha256: spec.sha256, forecastFreezeSha256: frozen.sha256, freezeReceiptSha256: receipt.sha256,
    comparisonSha256: actuals.comparisonSha256, decision: pass ? "development-pass" : "development-fail", formations };
}

writeFileSync(output, JSON.stringify(command === "freeze" ? freeze() : score(), null, 2) + "\n", { flag: "wx" });
