import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = "research/valuation";
const store = ".valuation-backtest/snapshots/objects";
const horizons = [1, 3, 5];
const methods = ["incumbent", "persistence", "normalized"];
const targets = [
  { name: "revenue", observed: "revenue", scale: "revenue",
    fields: ["forecastRevenue", "persistenceRevenue", "normalizedRevenue"] },
  { name: "cash-flow-per-share", observed: "cashFlowPerFormationShare", scale: "revenuePerShare",
    fields: ["forecastCash", "persistenceCash", "normalizedCash"] },
];
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const byMethod = (fn) => Object.fromEntries(methods.map((method, index) => [method, fn(index, method)]));
const average = (numbers) => numbers.length ? numbers.reduce((sum, value) => sum + value, 0) / numbers.length : null;
const issuers = (rows) => new Set(rows.map(({ issuer }) => issuer));
const meanAbsoluteError = (rows, index) => average(rows.map(({ errors }) => Math.abs(errors[index])));
const close = (left, right, label) => assert.ok(Math.abs(left - right) < 1e-10, label);
function pinned(path, hash) {
  const bytes = readFileSync(path);
  assert.equal(sha256(bytes), hash, path);
  return JSON.parse(bytes);
}

function calculate(rows) {
  return byMethod((index) => {
    const errors = rows.map((row) => row.errors[index]).sort((a, b) => a - b);
    const absolute = errors.map(Math.abs).sort((a, b) => a - b);
    const middle = Math.floor(errors.length / 2);
    return {
      mae: average(absolute),
      medianSigned: errors.length ? (errors[Math.floor((errors.length - 1) / 2)] + errors[middle]) / 2 : null,
      p90: absolute[Math.ceil(0.9 * absolute.length) - 1] ?? null,
    };
  });
}

function quarter(score, forecastRows, target, horizon) {
  const rows = [];
  let controlOnly = 0;
  const archived = score.aggregate.find((item) => item.horizon === horizon).metrics[target.name];
  for (const row of score.rows) {
    const path = row.paths.find((item) => item.horizon === horizon);
    const actual = row.actuals.find((item) => item.horizon === horizon);
    const scale = row.anchor?.[target.scale];
    const observed = actual?.[target.observed];
    if (!path || !Number.isFinite(observed) || !(scale > 0)) continue;
    const [model, persistence, normalized] = target.fields.map((field) => path[field]);
    if (![persistence, normalized].every(Number.isFinite)) continue;
    if (model === null) {
      controlOnly++;
      continue;
    }
    assert.ok(Number.isFinite(model));
    const forecast = forecastRows.get(row.securityId);
    assert.ok(forecast && row.route === "operating" && /^\d{10}$/.test(row.issuerId), row.securityId);
    assert.equal(row.issuerId, forecast.issuerId, row.securityId);
    assert.deepEqual(row.anchor, forecast.anchor, row.securityId);
    assert.deepEqual(path, forecast.paths.find((item) => item.horizon === horizon), row.securityId);
    const observedAt = new Date(actual.target.acceptedAt).toISOString();
    assert.ok(observedAt.slice(0, 10) >= score.decisionDate, row.securityId);
    rows.push({
      key: `${score.decisionDate}/${row.securityId}`, issuer: row.issuerId, observedAt,
      scopeChanged: Boolean(actual.scopeChanged),
      errors: [model, persistence, normalized].map((value) => (value - observed) / scale * 100),
    });
  }
  assert.equal(rows.length, archived.pairedRows);
  assert.ok(rows.length > 0, "No observations for the registered target and horizon.");
  assert.equal(controlOnly, archived.controlsOnWithheld.rows);
  assert.equal(issuers(rows).size, rows.length, score.decisionDate);
  const metrics = calculate(rows);
  for (const method of methods) {
    close(metrics[method].mae, archived[method].maePctOfFormationScale, `${score.decisionDate} ${target.name} ${horizon} MAE`);
    close(metrics[method].medianSigned, archived[method].medianSignedErrorPctOfFormationScale, "Signed median mismatch");
    close(metrics[method].p90, archived[method].p90AbsoluteErrorPctOfFormationScale, "Tail mismatch");
  }
  return { formation: score.decisionDate, rows, controlOnly, metrics };
}

const floorBytes = readFileSync(join(root, "formation-floor-receipt.json"));
const floor = JSON.parse(floorBytes);
assert.equal(floor.formations.length, 8);
assert.equal(floor.blocks.length, 2);
const inputs = floor.formations.map(({ formation, scoreSha256, receipt, receiptSha256 }) => {
  const registration = pinned(join(root, receipt), receiptSha256);
  const score = pinned(join(store, scoreSha256), scoreSha256);
  assert.equal((registration.report ?? registration.reports.cash).sha256, scoreSha256);
  assert.equal(score.decisionDate, formation);
  assert.equal(score.forecastSha256, registration.forecastSha256);
  const forecast = pinned(join(store, score.forecastSha256), score.forecastSha256);
  assert.equal(forecast.decisionDate, formation);
  assert.ok(forecast.rows.every((row) => !("actuals" in row)));
  const forecastRows = new Map(forecast.rows.map((row) => [row.securityId, row]));
  assert.equal(forecastRows.size, forecast.rows.length);
  assert.equal(score.rows.length, forecastRows.size);
  assert.equal(new Set(score.rows.map((row) => row.securityId)).size, forecastRows.size);
  assert.ok(score.rows.every((row) => forecastRows.has(row.securityId)));
  return { formation, scoreSha256, forecastSha256: score.forecastSha256, score,
    forecastRows };
});

function describeBlock(cohorts, fixed) {
  const rows = cohorts.flatMap((cohort) => cohort.rows);
  const issuerGroups = [...Map.groupBy(rows, (row) => row.issuer).values()];
  const comparable = rows.filter(({ scopeChanged }) => !scopeChanged);
  const fixedCohorts = cohorts.map((cohort) => cohort.rows.filter(({ key }) => fixed.has(key)));
  assert.ok(fixedCohorts.every((group) => group.length > 0), "The fixed-horizon sample must retain each formation.");
  return {
    firstFormation: cohorts[0].formation, lastFormation: cohorts.at(-1).formation,
    observations: rows.length, issuers: issuerGroups.length,
    latestAcceptance: rows.map(({ observedAt }) => observedAt).sort().at(-1),
    controlsScoredWithoutIncumbent: cohorts.reduce((sum, item) => sum + item.controlOnly, 0),
    metrics: calculate(rows),
    equalFormationMae: byMethod((_, method) => average(cohorts.map(({ metrics }) => metrics[method].mae))),
    equalIssuerMae: byMethod((i) => average(issuerGroups.map((group) => meanAbsoluteError(group, i)))),
    fixedHorizonSample: {
      observations: fixedCohorts.flat().length,
      equalFormationMae: byMethod((i) => average(fixedCohorts.map((group) => meanAbsoluteError(group, i)))),
    },
    excludingRecordedScopeChanges: {
      observations: comparable.length, mae: byMethod((i) => meanAbsoluteError(comparable, i)),
    },
  };
}

function sameIssuersAcrossBlocks(early, late) {
  const groups = (cohorts) => Map.groupBy(cohorts.flatMap(({ rows }) => rows), ({ issuer }) => issuer);
  const earlier = groups(early);
  const later = groups(late);
  const shared = [...earlier.keys()].filter((issuer) => later.has(issuer)).sort();
  assert.ok(shared.length > 1, "The period comparison requires recurring issuers.");
  const issuerMae = (block) => shared.map((issuer) => methods.map((_, i) => meanAbsoluteError(block.get(issuer), i)));
  const first = issuerMae(earlier);
  const last = issuerMae(later);
  function describe(block, points) {
    const mae = byMethod((i) => average(points.map((metrics) => metrics[i])));
    const compare = (i) => {
      const paired = points.map((values) => values[0] - values[i]);
      const total = paired.reduce((sum, value) => sum + value, 0);
      const leaveOneOut = paired.map((value) => (total - value) / (paired.length - 1));
      return { incumbentMinusControl: total / paired.length, issuersBeatingControl: paired.filter((value) => value < 0).length,
        leaveOneIssuerOut: { lower: Math.min(...leaveOneOut), upper: Math.max(...leaveOneOut) } };
    };
    return {
      observations: shared.reduce((sum, issuer) => sum + block.get(issuer).length, 0), mae,
      comparisons: { persistence: compare(1), normalized: compare(2) },
    };
  }
  const earlyResult = describe(earlier, first);
  const lateResult = describe(later, last);
  return {
    issuersInEarlierBlock: earlier.size, issuersInLaterBlock: later.size, issuersInBothBlocks: shared.length,
    earlier: earlyResult, later: lateResult,
    laterMinusEarlierMae: byMethod((_, method) => lateResult.mae[method] - earlyResult.mae[method]),
    laterMinusEarlierIncumbentGap: Object.fromEntries(methods.slice(1).map((control) => [control,
      lateResult.comparisons[control].incumbentMinusControl - earlyResult.comparisons[control].incumbentMinusControl])),
  };
}

const results = targets.map((target) => {
  const all = horizons.map((horizon) => inputs.map(({ score, forecastRows }) => quarter(score, forecastRows, target, horizon)));
  const inventory = all.map((cohorts) => new Set(cohorts.flatMap(({ rows }) => rows.map(({ key }) => key))));
  const fixed = new Set([...inventory[0]].filter((key) => inventory.every((group) => group.has(key))));
  return { target: target.name, horizons: all.map((cohorts, index) => {
    const early = cohorts.slice(0, floor.blocks[0].formationQuarters);
    const late = cohorts.slice(early.length);
    assert.equal(early[0].formation, floor.blocks[0].firstFormation);
    assert.equal(late.at(-1).formation, floor.blocks[1].lastFormation);
    const earlyResult = describeBlock(early, fixed);
    const lateResult = describeBlock(late, fixed);
    assert.ok(earlyResult.latestAcceptance.slice(0, 10) < lateResult.firstFormation);
    const victories = cohorts.filter(({ metrics }) => metrics.incumbent.mae < Math.min(metrics.persistence.mae, metrics.normalized.mae));
    return {
      horizon: horizons[index], observations: earlyResult.observations + lateResult.observations,
      formationsBeatingBothControls: victories.length,
      blocks: [earlyResult, lateResult],
      sameIssuersAcrossBlocks: sameIssuersAcrossBlocks(early, late),
      formations: cohorts.map(({ formation, rows, controlOnly, metrics }) => ({
        formation, observations: rows.length, controlsScoredWithoutIncumbent: controlOnly, metrics,
      })),
    };
  }) };
});

console.log(JSON.stringify({
  schemaVersion: 1, mode: "descriptive large-cap operating-company development scorecard",
  formationFloorSha256: sha256(floorBytes), runnerSha256: sha256(readFileSync(new URL(import.meta.url))),
  inputs: inputs.map(({ formation, scoreSha256, forecastSha256 }) => ({ formation, scoreSha256, forecastSha256 })),
  results,
}, null, 2));
