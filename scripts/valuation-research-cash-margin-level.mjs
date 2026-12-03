import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";

const research = "research/valuation";
const objects = process.env.AMBER_CASH_TRIAL_OBJECTS ?? ".valuation-backtest/snapshots/objects";
const horizons = [1, 3, 5];
const methods = ["incumbent", "candidate", "persistence", "normalized"];
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const codeSha256 = sha256(readFileSync(new URL(import.meta.url)));

function checked(path, digest) {
  assert.match(digest, /^[a-f0-9]{64}$/);
  const bytes = readFileSync(path);
  assert.equal(sha256(bytes), digest, `Changed input ${path}`);
  return bytes;
}

function object(digest) {
  return checked(join(objects, digest), digest);
}

function archive(data) {
  const bytes = gzipSync(JSON.stringify(data) + "\n");
  const digest = sha256(bytes);
  const path = join(objects, digest);
  if (existsSync(path)) checked(path, digest);
  else writeFileSync(path, bytes, { flag: "wx" });
  return { sha256: digest, bytes: bytes.length };
}

function freeze(spec) {
  const formations = spec.formations.map(({ formation, forecastSha256, evidenceSha256, ledgerSha256 }) => {
    const forecast = JSON.parse(object(forecastSha256));
    assert.equal(forecast.schemaVersion, 2);
    assert.equal(forecast.decisionDate, formation);
    assert.equal(forecast.formationEvidenceSha256, evidenceSha256);
    assert.equal(forecast.decisionLedgerSha256, ledgerSha256);
    const rows = [];
    for (const row of forecast.rows) {
      assert.ok(!("actuals" in row), "Forecast inputs must exclude outcomes");
      const { issuerId, securityId, anchor, paths } = row;
      if (row.route !== "operating" || row.lens !== "fcf" || row.stage !== "positive-cash-flow" ||
          !issuerId || !(anchor?.revenuePerShare > 0) || !(anchor.revenue > 0) || !(anchor.shares > 0) ||
          paths.map(({ horizon }) => horizon).join() !== horizons.join() || paths.some((path) =>
            !(path.forecastRevenue > 0) || ![path.forecastCash, path.persistenceCash, path.normalizedCash].every(Number.isFinite))) continue;
      const estimates = paths.map((path) => {
        const baseCash = path.normalizedCash / (1 + spec.candidate.normalizedControlGrowth) ** path.horizon;
        const netMarginCash = baseCash * path.forecastRevenue / anchor.revenue;
        return { horizon: path.horizon, baseCash, incumbent: path.forecastCash, candidate: netMarginCash,
          persistence: path.persistenceCash, normalized: path.normalizedCash };
      });
      assert.ok(estimates.every(({ baseCash }) => Math.abs(baseCash - estimates[0].baseCash) <= 1e-10 *
        Math.max(1, Math.abs(baseCash))), `Three-year median cash basis changed across horizons for ${securityId}`);
      rows.push({ issuerId, securityId, revenuePerShare: anchor.revenuePerShare, estimates });
    }
    assert.equal(new Set(rows.map(({ issuerId }) => issuerId)).size, rows.length);
    return { formation, originalRows: forecast.rows.length, rows };
  });
  return { data: archive(formations), formations: formations.map(({ formation, originalRows, rows }) =>
    ({ formation, originalRows, candidateRows: rows.length })) };
}

function summarize(rows) {
  assert.ok(rows.length > 0);
  const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
  const result = Object.fromEntries(methods.map((method) => {
    const signed = rows.map(({ errors }) => errors[method]).sort((a, b) => a - b);
    const absolute = signed.map(Math.abs).sort((a, b) => a - b);
    const median = (signed[Math.floor((signed.length - 1) / 2)] + signed[Math.floor(signed.length / 2)]) / 2;
    return [method, { mae: mean(absolute), medianSigned: median, meanSigned: mean(signed),
      p90: absolute[Math.ceil(absolute.length * 0.9) - 1] }];
  }));
  return { observations: rows.length, issuers: new Set(rows.map(({ issuerId }) => issuerId)).size,
    changedIssuers: new Set(rows.filter(({ changed }) => changed).map(({ issuerId }) => issuerId)).size,
    lastAcceptedAt: rows.map(({ acceptedAt }) => new Date(acceptedAt).toISOString()).sort().at(-1), methods: result };
}

function score(spec, frozenPath, manifest) {
  const frozenBytes = readFileSync(frozenPath);
  const frozen = JSON.parse(frozenBytes);
  for (const [key, value] of Object.entries(manifest)) assert.equal(frozen[key], value);
  const capture = JSON.parse(gunzipSync(object(frozen.data.sha256)));
  assert.equal(capture.length, spec.formations.length);
  const formations = capture.map(({ formation, rows }, index) => {
    const input = spec.formations[index];
    assert.equal(formation, input.formation);
    const receipt = JSON.parse(object(input.scoreSha256));
    assert.equal(receipt.decisionDate, formation);
    assert.equal(receipt.forecastSha256, input.forecastSha256);
    const outcomes = new Map(receipt.rows.map((row) => [row.securityId, row]));
    assert.equal(outcomes.size, receipt.rows.length);
    const comparisons = horizons.map((horizon) => {
      const matched = rows.flatMap(({ issuerId, securityId, revenuePerShare, estimates }) => {
        const source = outcomes.get(securityId);
        assert.ok(source && source.issuerId === issuerId && source.anchor.revenuePerShare === revenuePerShare);
        const observed = source.actuals.find((row) => row.horizon === horizon);
        if (!observed?.target || observed.scopeChanged || observed.shareWithholding ||
            !Number.isFinite(observed.cashFlowPerFormationShare)) return [];
        const acceptedAt = observed.target.acceptedAt;
        assert.ok(Date.parse(acceptedAt) > Date.parse(input.decisionAt));
        const estimate = estimates.find((path) => path.horizon === horizon);
        const errors = Object.fromEntries(methods.map((method) =>
          [method, (estimate[method] - observed.cashFlowPerFormationShare) / revenuePerShare * 100]));
        return [{ issuerId, securityId, acceptedAt, changed: Math.abs(estimate.candidate - estimate.incumbent) > 1e-12, errors }];
      });
      return { horizon, withheld: rows.length - matched.length, matched };
    });
    return { formation, comparisons };
  });
  const primary = spec.candidate.primaryHorizon;
  const results = formations.map(({ formation, comparisons }) => ({ formation, horizons: comparisons.map(({ horizon, withheld, matched }) =>
    ({ horizon, withheld, ...summarize(matched) })) }));
  const rule = spec.gate;
  const blocks = [formations.slice(0, 4), formations.slice(4)].map((block) => {
    const rows = block.flatMap(({ comparisons }) => comparisons.find(({ horizon }) => horizon === primary).matched);
    const summary = summarize(rows);
    const { incumbent, candidate, persistence, normalized } = summary.methods;
    const [[largestIssuer]] = [...Map.groupBy(rows, ({ issuerId }) => issuerId)].map(([issuerId, issuerRows]) =>
      [issuerId, issuerRows.reduce((gain, { errors }) => gain + Math.abs(errors.incumbent) - Math.abs(errors.candidate), 0)])
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const sensitivity = summarize(rows.filter(({ issuerId }) => issuerId !== largestIssuer));
    return { from: block[0].formation, through: block.at(-1).formation, ...summary, gates: {
      improvement: incumbent.mae - candidate.mae >= rule.minimumBlockMaeImprovementVsReferencePctOfFormationScale,
      lowerErrorThanBothControls: candidate.mae < Math.min(persistence.mae, normalized.mae),
      tail: candidate.p90 - incumbent.p90 <= rule.maximumBlockP90RegressionVsReferencePctOfFormationScale,
      medianBias: Math.abs(candidate.medianSigned) - Math.abs(incumbent.medianSigned) <=
        rule.maximumBlockAbsoluteMedianBiasRegressionVsReferencePctOfFormationScale,
      lowerErrorWithoutLargestIssuer: methods.filter((method) => method !== "candidate").every((method) =>
        sensitivity.methods.candidate.mae < sensitivity.methods[method].mae),
    }, withoutLargestIssuer: { issuerId: largestIssuer, ...sensitivity } };
  });
  const quarters = results.map(({ horizons: summaries }) => summaries.find(({ horizon }) => horizon === primary));
  const gates = {
    chronology: Date.parse(blocks[0].lastAcceptedAt) < Date.parse(spec.formations[4].decisionAt),
    minimumMatchedIssuers: quarters.every(({ issuers }) => issuers >= rule.minimumMatchedIssuersPerFormation),
    minimumChangedIssuers: quarters.every(({ changedIssuers }) => changedIssuers >= rule.minimumChangedIssuersPerFormation),
    quarterlyRegression: quarters.every(({ methods: values }) => values.candidate.mae - values.incumbent.mae <=
      rule.maximumQuarterMaeRegressionVsReferencePctOfFormationScale),
    bothBlocks: blocks.every(({ gates: checks }) => Object.values(checks).every(Boolean)),
  };
  return { forecastFreezeSha256: sha256(frozenBytes), decision: Object.values(gates).every(Boolean) ?
    "development-pass" : "development-fail", gates, formations: results, blocks, detail: archive(formations) };
}

const [command, registration, output, frozenPath] = process.argv.slice(2);
assert.ok(registration && output && (command === "freeze" ? !frozenPath : command === "score" && frozenPath),
  "Usage: cash-margin-level.mjs freeze REGISTRATION OUTPUT or score REGISTRATION OUTPUT FREEZE");
const specification = readFileSync(registration);
const spec = JSON.parse(specification);
assert.ok(spec.schemaVersion === 1 && spec.candidate.primaryHorizon === 3 && spec.candidate.reportedHorizons.join() === horizons.join());
const prior = JSON.parse(checked(join(research, "cash-margin-fade-registration.json"), spec.sourcePins.priorRegistration));
assert.deepEqual(spec.formations, prior.formations);
const thresholds = ({ decision: _decision, ...numbers }) => numbers;
assert.deepEqual(thresholds(spec.gate), thresholds(prior.gate));
const manifest = { schemaVersion: 1, trial: spec.trial, registrationSha256: sha256(specification), codeSha256,
  runtime: process.version };
if (command === "score") {
  checked(join(research, "cash-margin-fade-score.json"), spec.sourcePins.priorDecision);
  checked(join(research, "operating-cash-error-drivers.json"), spec.sourcePins.primaryDiagnostic);
}
const outcome = command === "freeze" ? freeze(spec) : score(spec, frozenPath, manifest);
writeFileSync(output, JSON.stringify({ ...manifest, ...outcome }, null, 2) + "\n", { flag: "wx" });
