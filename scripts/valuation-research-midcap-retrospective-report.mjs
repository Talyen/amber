import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { scoreFundamentalForecasts } from "./valuation-research-fundamentals.ts";

const [input, mode] = process.argv.slice(2);
assert.ok(input && (!mode || mode === "--small-cap"),
  "Supply the private expanded cohort evidence directory and optional --small-cap.");
const smallCap = mode === "--small-cap";
const study = `research/valuation/cohorts/${smallCap ? "ijr-2023q3" : "mdy-2023q3"}`;
const freeze = join(input, "retrospective-freeze");
const outcomes = join(input, "three-year-outcomes");
const splits = join(input, "three-year-splits");
const registrationBytes = readFileSync(join(freeze, "registration.json"));
assert.deepEqual(registrationBytes, readFileSync(join(study, "three-year-registration.json")));
const registration = JSON.parse(registrationBytes);
const preview = JSON.parse(readFileSync(join(input, "expanded-formation", "forecasts.json"), "utf8"));
const receiptBytes = readFileSync(join(outcomes, "receipts.json"));
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const receipt = JSON.parse(receiptBytes);
assert.equal(receipt.registrationSha256, sha(registrationBytes));
assert.equal(registration.previewSha256, sha(readFileSync(join(input, "expanded-formation", "forecasts.json"))));
const scored = scoreFundamentalForecasts(join(freeze, "fundamental-forecasts.json"),
  outcomes, outcomes, splits, join(outcomes, "reconciliation-policy.json"));
assert.equal(scored.forecastSha256, registration.forecastSha256);
const missingBytes = smallCap ? null : readFileSync(join(study, "three-year-missing-filings.json"));
const missing = missingBytes ? JSON.parse(missingBytes) : { acquisitions: [] };
const frozen = new Map(scored.rows.filter(({ anchor }) => anchor).map((row) => [row.issuerId, row]));
for (const { issuerId, ticker, completed, source } of missing.acquisitions) {
  assert.equal(frozen.get(issuerId)?.ticker, ticker);
  assert.equal(receipt.results[issuerId]?.status, "waiting-filing");
  assert.ok(completed > registration.decisionDate && completed <= scored.outcomeAvailabilityThrough);
  assert.match(source, /^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\//);
}
assert.equal(new Set(missing.acquisitions.map(({ issuerId }) => issuerId)).size, missing.acquisitions.length);

const policyBytes = readFileSync(join(outcomes, "reconciliation-policy.json"));
if (smallCap) assert.deepEqual(policyBytes, readFileSync(join(study, "three-year-share-reconciliation.json")));
const policy = JSON.parse(policyBytes);
for (const { file, sha256 } of policy.originalShareDocuments ?? []) {
  assert.match(file, /^[a-z0-9.-]+$/);
  assert.equal(sha(readFileSync(join(outcomes, "share-documents", file))), sha256);
}
let originalFactPayloads = 0;
const splitFlags = [];
for (const [issuerId, result] of Object.entries(receipt.results)) {
  for (const pin of result.originalEvidence) {
    const raw = readFileSync(join(outcomes, "original-objects", pin.sha256));
    assert.equal(sha(raw), pin.sha256);
    if (pin.name !== `CIK${issuerId}.json`) continue;
    const { facts } = JSON.parse(raw);
    if (!facts) continue;
    originalFactPayloads += 1;
    for (const taxonomy of Object.values(facts)) {
      for (const [tag, fact] of Object.entries(taxonomy)) {
        if (!/Split.*ConversionRatio/.test(tag)) continue;
        for (const rows of Object.values(fact.units)) {
          for (const row of rows) {
            if (row.end > registration.decisionDate && row.end <= policy.splitArchiveThrough &&
                row.filed <= registration.outcomeAvailabilityThrough && row.val !== 0 && row.val !== 1) {
              splitFlags.push({ issuerId, tag, end: row.end, factor: row.val });
            }
          }
        }
      }
    }
  }
}
assert.ok(splitFlags.every(({ issuerId, factor }) =>
  smallCap && policy.verifiedSplits.some((event) => event.issuerId === issuerId && event.factor === factor)),
"Filed split facts need independent share-basis reconciliation before scoring.");
const { createdAt, ...reproducibleScore } = scored;
assert.ok(createdAt);
const models = new Map(preview.candidates.map((row) => [row.securityId, row]));
const paths = [
  [0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0],
];
const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
const product = (values) => values.reduce((value, term) => value * term, 1);
const sample = scored.rows.flatMap(({ securityId, anchor, actuals, paths: estimates }) => {
  const actual = actuals.find(({ horizon }) => horizon === 3);
  const estimate = estimates.find(({ horizon }) => horizon === 3);
  if (!anchor || !actual || !estimate || actual.cashFlowPerFormationShare == null ||
      estimate.forecastCash == null || estimate.persistenceCash == null || estimate.normalizedCash == null) return [];
  const scale = anchor.revenuePerShare;
  assert.ok(scale > 0);
  const pct = (value) => 100 * value / scale;
  const error = (forecast) => Math.abs(pct(forecast - actual.cashFlowPerFormationShare));
  const model = models.get(securityId).projection.annualForecasts.find(({ year }) => year === 3);
  assert.ok(model && model.afterTaxInterest !== null);
  let decomposition = null;
  if (actual.revenue > 0 && actual.actualSharesInFormationUnits > 0 && model.revenueBase > 0 && model.dilutedShares > 0) {
    const observed = [actual.revenue,
      actual.cashFlowPerFormationShare * actual.actualSharesInFormationUnits / actual.revenue, 1 / actual.actualSharesInFormationUnits];
    const predicted = [model.revenueBase, (model.recurringCashFlow - model.afterTaxInterest) / model.revenueBase, 1 / model.dilutedShares];
    assert.ok(Math.abs(pct(product(observed) - actual.cashFlowPerFormationShare)) < 1e-10);
    assert.ok(Math.abs(pct(product(predicted) - estimate.forecastCash)) < 1e-10);
    const signed = [0, 0, 0];
    for (const order of paths) {
      const terms = [...observed];
      for (const index of order) {
        const before = product(terms);
        terms[index] = predicted[index];
        signed[index] += pct(product(terms) - before) / paths.length;
      }
    }
    assert.ok(Math.abs(signed.reduce((sum, value) => sum + value, 0) - pct(estimate.forecastCash - actual.cashFlowPerFormationShare)) < 1e-10);
    decomposition = signed.map(Math.abs);
  }
  return [{ incumbent: error(estimate.forecastCash), persistence: error(estimate.persistenceCash),
    normalized: error(estimate.normalizedCash), decomposition }];
});
const outcome = scored.aggregate.find(({ horizon }) => horizon === 3).metrics;
assert.equal(sample.length, outcome["cash-flow-per-share"].pairedRows);
const comparator = (control) => {
  const differences = sample.map((row) => row.incumbent - row[control]);
  const omissions = differences.map((_, index) => mean(differences.filter((_, j) => j !== index)));
  return { meanDifference: mean(differences), leaveOneIssuerOut: { low: Math.min(...omissions), high: Math.max(...omissions) },
    controlsBeatIncumbent: differences.filter((value) => value > 0).length };
};
const decomposed = sample.flatMap(({ decomposition }) => decomposition ? [decomposition] : []);
console.log(JSON.stringify({
  schemaVersion: 1, scope: `One retrospective 2023 ${smallCap ? "small-cap" : "mid-cap"} snapshot. Matched issuer analysis is descriptive.`,
  formationDate: registration.decisionDate, horizon: registration.horizon, previewSha256: registration.previewSha256,
  forecastSha256: registration.forecastSha256, reproducibleScoreSha256: sha(JSON.stringify(reproducibleScore)),
  outcomeCollectionSha256: sha(receiptBytes), splitSourceSha256: scored.marketSha256,
  splitScreen: { through: policy.splitArchiveThrough, originalFactPayloads, filedSplitRatioFlags: splitFlags.length },
  ...(smallCap ? { shareReconciliationSha256: sha(policyBytes) } :
    { missingAfterAcquisition: { issuers: missing.acquisitions.length, sourceReceiptSha256: sha(missingBytes) } }),
  outcomeAvailabilityThrough: scored.outcomeAvailabilityThrough, floor: 30, registeredIssuers: registration.registeredIssuers,
  matchedCashForecasts: sample.length, disposition: sample.length < 30 ? "below-matched-issuer-floor" : "descriptive-cohort-comparison",
  collectionStatuses: Object.fromEntries([...Map.groupBy(Object.values(receipt.results), ({ status }) => status)]
    .sort().map(([status, rows]) => [status, rows.length])),
  pairedCash: outcome["cash-flow-per-share"], pairedRevenue: outcome.revenue,
  cashSensitivity: { persistence: comparator("persistence"), normalized: comparator("normalized") },
  cashDriverAttribution: {
    observations: decomposed.length,
    revenueMeanAbsolute: mean(decomposed.map(([revenue]) => revenue)),
    netCashMarginMeanAbsolute: mean(decomposed.map(([, margin]) => margin)),
    dilutedShareCountMeanAbsolute: mean(decomposed.map(([, , shares]) => shares)),
  },
}, null, 2));
