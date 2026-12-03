import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deriveFundamentalForecasts } from "./valuation-research-fundamentals.ts";

const [command, registration, archive, output, frozenPath, freezeReceiptPath] = process.argv.slice(2);
assert.ok(registration && archive && output && (command === "freeze" ? !frozenPath && !freezeReceiptPath :
  command === "score" && frozenPath && freezeReceiptPath),
"Use freeze REGISTRATION ARCHIVE OUTPUT or score REGISTRATION ARCHIVE OUTPUT FORECAST_FREEZE FREEZE_RECEIPT.");

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const read = (path) => {
  const bytes = readFileSync(path);
  return { data: JSON.parse(bytes), sha256: sha256(bytes) };
};
const spec = read(registration);
assert.equal(spec.data.trial, "operating-fcf-starting-margin-cfo-smoothing");
assert.equal(spec.data.schemaVersion, 1);
const runnerSha256 = sha256(readFileSync(new URL(import.meta.url)));
const yearKeys = { 1: "oneYear", 3: "threeYears" };
assert.deepEqual(spec.data.horizons, [1, 3]);
assert.equal(spec.data.primaryHorizon, 3);

const median = (values) => {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
const clampStart = (rate) => Math.max(-0.15, Math.min(0.60, rate));

function cashHistory(annuals) {
  const current = annuals.at(-1);
  const recent = annuals.filter(({ fiscalYear }) => fiscalYear !== "TTM").slice(-3);
  const complete = ({ revenue, operatingCashFlow, capex, sbc }) => revenue > 0 &&
    [revenue, operatingCashFlow, capex, sbc].every(Number.isFinite);
  if (!current || !complete(current) || recent.length !== 3 || !recent.every(complete) || recent.slice(1).some((period, index) => {
    const gap = (Date.parse(period.periodEndDate) - Date.parse(recent[index].periodEndDate)) / 86_400_000;
    return !(gap >= 330 && gap <= 400);
  })) return null;
  return { current, normalizedCfoRate: median(recent.map(({ operatingCashFlow, revenue }) => operatingCashFlow / revenue)) };
}

function freeze() {
  const cohorts = spec.data.cohorts.map(({ date, size, source, forecastSha256 }) => {
    const directory = join(archive, source);
    const frozen = read(join(directory, "fundamental-forecasts.json"));
    assert.equal(frozen.sha256, forecastSha256);
    assert.equal(frozen.data.decisionDate, date);
    assert.equal(frozen.data.sourceSha256["src/lib/finance.ts"], spec.data.financeSha256);
    const evidencePath = join(directory, "evidence.jsonl");
    const evidenceBytes = readFileSync(evidencePath);
    assert.equal(sha256(evidenceBytes), frozen.data.formationEvidenceSha256);
    const evidence = new Map(evidenceBytes.toString().trim().split("\n").map((line) => JSON.parse(line))
      .map(({ securityId, annuals }) => [securityId, annuals]));
    const projections = new Map();
    const localPolicy = join(directory, "fundamental-policy.json");
    const replay = deriveFundamentalForecasts(directory, evidencePath,
      existsSync(localPolicy) ? localPolicy : join(directory, "format-policy.json"), (security, horizon, step) => {
        projections.set(`${security}:${horizon}`, step);
      });
    assert.equal(replay.sourceSha256["src/lib/finance.ts"], spec.data.financeSha256);
    const primaryPaths = ({ paths, ...row }) => ({ ...row, paths: paths.filter(({ horizon }) => horizon === 1 || horizon === 3) });
    assert.equal(replay.rows.length, frozen.data.rows.length);
    const rows = replay.rows.flatMap((row, index) => {
      assert.deepEqual(primaryPaths(row), primaryPaths(frozen.data.rows[index]), row.securityId);
      const { securityId, issuerId, route, lens, anchor, paths } = row;
      if (route !== "operating" || lens !== "fcf" || !issuerId || !(anchor?.revenuePerShare > 0)) return [];
      const history = cashHistory(evidence.get(securityId));
      if (!history) return [];
      const { current, normalizedCfoRate } = history;
      const forecast = paths.filter(({ horizon }) => spec.data.horizons.includes(horizon));
      if (forecast.length !== 2 || forecast.some(({ forecastCash, persistenceCash, normalizedCash }) =>
        ![forecastCash, persistenceCash, normalizedCash].every(Number.isFinite))) return [];
      const cashForecasts = forecast.map(({ horizon, forecastRevenue, forecastCash, persistenceCash, normalizedCash }) => {
        const step = projections.get(`${securityId}:${horizon}`);
        assert.ok(step && Number.isFinite(step.afterTaxInterest) && step.revenueBase === forecastRevenue && step.dilutedShares > 0);
        assert.equal(current.revenue, anchor.revenue);
        const original = (current.operatingCashFlow - current.capex - current.sbc + step.afterTaxInterest) / current.revenue;
        const adjusted = normalizedCfoRate + (step.afterTaxInterest - current.capex - current.sbc) / current.revenue;
        const shift = (clampStart(adjusted) - clampStart(original)) * (1 - horizon / 5);
        return { horizon, incumbent: forecastCash, persistence: persistenceCash, normalized: normalizedCash,
          candidate: forecastCash + shift * step.revenueBase / step.dilutedShares };
      });
      return [{ securityId, issuerId, scale: anchor.revenuePerShare, cashForecasts }];
    });
    assert.equal(new Set(rows.map(({ issuerId }) => issuerId)).size, rows.length);
    return { date, size, forecastSha256, formationEvidenceSha256: frozen.data.formationEvidenceSha256, rows };
  });
  return { schemaVersion: 1, registrationSha256: spec.sha256, runnerSha256, cohorts };
}

const methods = ["incumbent", "persistence", "normalized", "candidate"];

function summarize(rows) {
  const metrics = Object.fromEntries(methods.map((method) => {
    const errors = rows.map(({ errors }) => errors[method]);
    const absolute = errors.map(Math.abs).sort((a, b) => a - b);
    return [method, { mae: mean(absolute), meanSigned: mean(errors), medianSigned: median(errors), p90: absolute[Math.ceil(0.9 * absolute.length) - 1] }];
  }));
  return { issuers: rows.length, changed: rows.filter(({ changed }) => changed).length, metrics };
}

function score() {
  assert.equal(read("research/valuation/cash-margin-level-score.json").sha256, spec.data.priorTrialSha256);
  assert.equal(read("research/valuation/operating-size-expanded-cash-components.json").sha256, spec.data.componentDiagnosticSha256);
  const frozen = read(frozenPath);
  const receipt = read(freezeReceiptPath);
  assert.equal(receipt.data.registrationSha256, spec.sha256);
  assert.equal(receipt.data.freezeSha256, frozen.sha256);
  assert.equal(frozen.data.registrationSha256, spec.sha256);
  assert.equal(frozen.data.runnerSha256, runnerSha256);
  assert.deepEqual(frozen.data, freeze());
  const actuals = JSON.parse(execFileSync(process.execPath,
    ["scripts/valuation-research-size-date-comparison.mjs", archive, "--export-expanded-trial-actuals"], { maxBuffer: 4 * 1024 * 1024 }));
  assert.equal(actuals.comparisonSha256, spec.data.comparisonSha256);
  const gate = spec.data.gate;
  const references = methods.filter((name) => name !== "candidate");
  const formations = actuals.cohorts.map(({ date, rows: bySize }) => ({ date,
    horizons: spec.data.horizons.map((horizon) => {
      const sizeRows = Object.fromEntries(Object.keys(bySize).map((size) => {
        const { rows } = frozen.data.cohorts.find((item) => item.date === date && item.size === size);
        const candidates = new Map(rows.map((row) => [row.issuerId, row]));
        const matched = bySize[size][yearKeys[horizon]].flatMap((observed) => {
          const row = candidates.get(observed.issuerId);
          if (!row) return [];
          assert.equal(row.securityId, observed.securityId);
          const forecast = row.cashForecasts.find((step) => step.horizon === horizon);
          const errors = Object.fromEntries(methods.map((method) => [method, (forecast[method] - observed.actualCash) * 100 / row.scale]));
          assert.ok(references.every((method) => Math.abs(Math.abs(errors[method]) - observed[method]) < 1e-10));
          return [{ issuerId: row.issuerId, changed: Math.abs(forecast.candidate - forecast.incumbent) > 1e-12, errors }];
        });
        assert.ok(matched.length > 1);
        return [size, matched];
      }));
      const pooledRows = Object.values(sizeRows).flat();
      assert.equal(new Set(pooledRows.map(({ issuerId }) => issuerId)).size, pooledRows.length);
      const bySizeSummary = Object.fromEntries(Object.entries(sizeRows).map(([size, rows]) => [size, summarize(rows)]));
      const pooled = summarize(pooledRows);
      const { candidate, incumbent } = pooled.metrics;
      const gain = (row) => Math.abs(row.errors.incumbent) - Math.abs(row.errors.candidate);
      const largestGain = pooledRows.reduce((largest, row) => gain(row) > gain(largest) ? row : largest);
      const omission = summarize(pooledRows.filter((row) => row !== largestGain));
      return { horizon, pooled, bySize: bySizeSummary, gates: {
        minimumMatchedBySize: Object.values(bySizeSummary).every(({ issuers }) => issuers >= gate.minimumMatchedBySize),
        minimumChanged: pooled.changed >= gate.minimumChanged,
        incumbentImprovement: incumbent.mae - candidate.mae >= gate.minimumIncumbentMaeImprovement,
        beatsBothControls: ["persistence", "normalized"].every((method) => candidate.mae < pooled.metrics[method].mae),
        maximumIncumbentRegressionBySize: Object.values(bySizeSummary).every(({ metrics }) =>
          metrics.candidate.mae - metrics.incumbent.mae <= gate.maximumSizeMaeRegression),
        tail: candidate.p90 - incumbent.p90 <= gate.maximumP90Regression,
        medianBias: Math.abs(candidate.medianSigned) - Math.abs(incumbent.medianSigned) <= gate.maximumAbsoluteMedianBiasRegression,
        beatsReferencesWithoutLargestGain: references.every((method) => omission.metrics.candidate.mae < omission.metrics[method].mae),
      }, withoutLargestGain: omission };
    }) }));
  const pass = formations.every(({ horizons }) => Object.values(horizons.find(({ horizon }) => horizon === spec.data.primaryHorizon).gates).every(Boolean));
  return { schemaVersion: 1, registrationSha256: spec.sha256, runnerSha256, forecastFreezeSha256: frozen.sha256,
    freezeReceiptSha256: receipt.sha256, comparisonSha256: actuals.comparisonSha256,
    decision: pass ? "development-pass" : "development-fail", formations };
}

writeFileSync(output, JSON.stringify(command === "freeze" ? freeze() : score(), null, 2) + "\n", { flag: "wx" });
