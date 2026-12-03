import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const research = "research/valuation";
const objects = ".valuation-backtest/snapshots/objects";
const horizons = [1, 3, 5];
const methods = [
  ["incumbent", "forecastRevenue", "forecastCash"],
  ["persistence", "persistenceRevenue", "persistenceCash"],
  ["normalized", "normalizedRevenue", "normalizedCash"],
];
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
const replaySources = new Set([
  "a7dfd514f882b02ee370a9b79a555fdcc30274bbc783a866fb467399624b1fd3",
  "dc0e182ccec6f5917de54718dfe622134a33861f0b620775e27b359ba61c69b2",
  "d0b55f71108a368380a41227dcc88d807c64c8cacd6e5c944497e65897e45cd5",
]);
const financeSha256 = "9fb7789621a16574c21998b6238cef98498b46dcbe2e2bf29d5609bea1a7398a";

function pinnedBytes(hash) {
  assert.match(hash, /^[a-f0-9]{64}$/);
  const bytes = readFileSync(join(objects, hash));
  assert.equal(sha256(bytes), hash);
  return bytes;
}

const readPinned = (hash) => JSON.parse(pinnedBytes(hash));
pinnedBytes(financeSha256);

function components(revenue, cash, actual, scale) {
  // Per-share cash at a given revenue includes both cash conversion and the
  // share denominator. The midpoint allocation divides their interaction evenly.
  const predictedCashPerRevenue = cash / revenue;
  const actualCashPerRevenue = actual.cashFlowPerFormationShare / actual.revenue;
  const revenueContribution = (revenue - actual.revenue) * (predictedCashPerRevenue + actualCashPerRevenue) / 2;
  const cashPerRevenueContribution = (predictedCashPerRevenue - actualCashPerRevenue) * (revenue + actual.revenue) / 2;
  const error = cash - actual.cashFlowPerFormationShare;
  assert.ok(Math.abs(error - revenueContribution - cashPerRevenueContribution) / scale < 1e-10);
  return {
    error: error / scale * 100,
    revenueContribution: revenueContribution / scale * 100,
    cashPerRevenueContribution: cashPerRevenueContribution / scale * 100,
    errorAtActualRevenue: (predictedCashPerRevenue * actual.revenue - actual.cashFlowPerFormationShare) / scale * 100,
  };
}

function summarize(rows, method) {
  assert.ok(rows.length > 0);
  const errors = rows.map((row) => row[method]);
  return {
    mae: mean(errors.map(({ error }) => Math.abs(error))),
    revenueMeanSigned: mean(errors.map(({ revenueContribution }) => revenueContribution)),
    cashPerRevenueMeanSigned: mean(errors.map(({ cashPerRevenueContribution }) => cashPerRevenueContribution)),
    revenueMeanAbsolute: mean(errors.map(({ revenueContribution }) => Math.abs(revenueContribution))),
    cashPerRevenueMeanAbsolute: mean(errors.map(({ cashPerRevenueContribution }) => Math.abs(cashPerRevenueContribution))),
    maeAtActualRevenue: mean(errors.map(({ errorAtActualRevenue }) => Math.abs(errorAtActualRevenue))),
  };
}

function incumbentComponents(path, anchor, actual) {
  const shares = actual.actualSharesInFormationUnits;
  assert.ok(shares > 0 && anchor.shares > 0);
  // Check aggregate cash against the audited fiscal or TTM facts.
  const amount = (field, normalize) => {
    const facts = actual.facts[field];
    assert.equal(facts.length, actual.mode === "TTM" ? 3 : 1);
    return facts.reduce((total, { val }, i) => total + (i === 2 ? -1 : 1) * normalize(val), 0) / 1e6;
  };
  const observedCash = amount("operatingCashFlow", (value) => value) -
    amount("capex", Math.abs) - amount("stockCompensation", Math.abs);
  assert.ok(Math.abs((observedCash / shares - actual.cashFlowPerFormationShare) / anchor.revenuePerShare) < 1e-10);
  const forecast = [path.forecastRevenue, path.forecastCash * anchor.shares / path.forecastRevenue, 1 / anchor.shares];
  const observed = [actual.revenue, observedCash / actual.revenue, 1 / shares];
  const cashPerShare = (terms) => terms.reduce((product, term) => product * term, 1);
  const percent = (amount) => 100 * amount / anchor.revenuePerShare;
  const change = [0, 0, 0];
  for (const order of orders) {
    const terms = observed.slice();
    for (const index of order) {
      const before = cashPerShare(terms);
      terms[index] = forecast[index];
      change[index] += percent(cashPerShare(terms) - before) / orders.length;
    }
  }
  const error = percent(path.forecastCash - actual.cashFlowPerFormationShare);
  assert.ok(Math.abs(change.reduce((sum, value) => sum + value, 0) - error) < 1e-10);
  return {
    revenueContribution: change[0], aggregateCashMarginContribution: change[1], dilutedShareContribution: change[2],
    errorAtActualShareCount: percent(cashPerShare([forecast[0], forecast[1], observed[2]]) - actual.cashFlowPerFormationShare),
    errorAtActualAggregateCashMargin: percent(cashPerShare([forecast[0], observed[1], forecast[2]]) - actual.cashFlowPerFormationShare),
  };
}

const floorBytes = readFileSync(join(research, "formation-floor-receipt.json"));
const floor = JSON.parse(floorBytes);
assert.equal(floor.formations.length, 8);
assert.equal(floor.blocks.length, 2);
const inputs = floor.formations.map(({ formation, scoreSha256 }) => {
  const score = readPinned(scoreSha256);
  const forecast = readPinned(score.forecastSha256);
  assert.equal(forecast.sourceSha256["src/lib/finance.ts"], financeSha256);
  const replaySource = forecast.sourceSha256["scripts/valuation-research-fundamentals.ts"];
  assert.ok(replaySources.has(replaySource), "Review the frozen projection share basis before extending this diagnostic.");
  pinnedBytes(replaySource);
  const frozen = new Map(forecast.rows.map((row) => [row.securityId, row]));
  assert.equal(score.decisionDate, formation);
  assert.equal(forecast.decisionDate, formation);
  assert.equal(frozen.size, score.rows.length);
  return { formation, scoreSha256, score, frozen, replaySource };
});

function measure(input, horizon) {
  const rows = [];
  for (const { securityId, anchor, paths, actuals } of input.score.rows) {
    const path = paths.find((item) => item.horizon === horizon);
    const actual = actuals.find((item) => item.horizon === horizon);
    const scale = anchor?.revenuePerShare;
    if (!(scale > 0 && actual?.revenue > 0) || !Number.isFinite(actual.cashFlowPerFormationShare) ||
        !path || !methods.every(([, revenue, cash]) => path[revenue] > 0 && Number.isFinite(path[cash]))) continue;
    const frozen = input.frozen.get(securityId);
    assert.equal(frozen.route, "operating");
    assert.deepEqual(frozen.anchor, anchor);
    assert.deepEqual(frozen.paths.find((item) => item.horizon === horizon), path);
    rows.push({
      ...Object.fromEntries(methods.map(([method, revenue, cash]) =>
        [method, components(path[revenue], path[cash], actual, scale)])),
      incumbentThreePart: incumbentComponents(path, anchor, actual),
    });
  }
  const original = input.score.aggregate.find((item) => item.horizon === horizon).metrics["cash-flow-per-share"];
  assert.ok(rows.length <= original.pairedRows);
  const stats = Object.fromEntries(methods.map(([method]) => [method, summarize(rows, method)]));
  const threePart = rows.map(({ incumbentThreePart }) => incumbentThreePart);
  const incumbentThreePart = Object.fromEntries(Object.keys(threePart[0]).map((key) =>
    [key, mean(threePart.map((row) => Math.abs(row[key])))]));
  if (rows.length === original.pairedRows) {
    for (const [method] of methods) assert.ok(Math.abs(stats[method].mae - original[method].maePctOfFormationScale) < 1e-10);
  }
  return { formation: input.formation, observations: rows.length, excludedFromCashSample: original.pairedRows - rows.length,
    stats, incumbentThreePart };
}

function blockMeans(cohorts) {
  return {
    observations: cohorts.reduce((sum, row) => sum + row.observations, 0),
    excludedFromCashSample: cohorts.reduce((sum, row) => sum + row.excludedFromCashSample, 0),
    incumbentThreePart: Object.fromEntries(Object.keys(cohorts[0].incumbentThreePart).map((key) =>
      [key, mean(cohorts.map((row) => row.incumbentThreePart[key]))])),
    stats: Object.fromEntries(methods.map(([method]) => [method,
      Object.fromEntries(Object.keys(cohorts[0].stats[method]).map((key) => [key, mean(cohorts.map((row) => row.stats[method][key]))])),
    ])),
  };
}

console.log(JSON.stringify({
  schemaVersion: 1,
  mode: "descriptive historical development cash forecast diagnostic",
  units: "percentage of formation revenue per share, blocks weight each quarter equally",
  formationFloorSha256: sha256(floorBytes),
  runnerSha256: sha256(readFileSync(new URL(import.meta.url))),
  incumbentDecompositionMethod: "Absolute errors and contributions as percentages of formation revenue per share. Contributions average all six substitution orders before taking the absolute value.",
  inputs: inputs.map(({ formation, scoreSha256, score, replaySource }) =>
    ({ formation, scoreSha256, forecastSha256: score.forecastSha256, replaySourceSha256: replaySource })),
  financeSha256,
  horizons: horizons.map((horizon) => {
    const formations = inputs.map((input) => measure(input, horizon));
    const split = floor.blocks[0].formationQuarters;
    return { horizon, blocks: [blockMeans(formations.slice(0, split)), blockMeans(formations.slice(split))], formations };
  }),
}, null, 2));
