import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [mode, directory, registry = "research/valuation/operating-size-horizons-2020q3-registration.json",
  extendedOutcomes, extensionRegistry] = process.argv.slice(2);
const extended = mode === "five-year-report";
assert.ok(directory && registry.endsWith("-registration.json") && (extended ? extendedOutcomes && extensionRegistry :
  !extendedOutcomes && !extensionRegistry && (mode === "freeze" || mode === "report")),
"Supply freeze or report and the comparison directory, or five-year-report with the base registration, outcome directory and extension registration.");
const digest = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const registration = read(registry);
const registrationSha256 = digest(registry);
const extension = extended ? read(extensionRegistry) : undefined;
const extensionSha256 = extended ? digest(extensionRegistry) : undefined;
if (extension) {
  assert.equal(extension.baseRegistrationSha256, registrationSha256);
  assert.equal(extension.baseFreezeSha256, digest(registry.replace(/-registration\.json$/, "-freeze.json")));
  assert.equal(extension.custodyIndexSha256, registration.custodyIndexSha256);
}
assert.equal(digest(registry.replace(/-registration\.json$/, "-source-receipt.json")), registration.sourceIntakeSha256);
assert.equal(digest("research/valuation/history.json"), registration.custodyIndexSha256);
if (registration.joinedAuditSha256) assert.equal(digest(join(directory, "joined-audits.json")), registration.joinedAuditSha256);
const stage = join(directory, "scoped-facts", "formation-facts-receipt.json");
const staged = read(stage);
assert.deepEqual(staged.formation, registration.formationCutoff);
assert.equal(staged.auditSha256, digest(join(directory, "joined-audits.json")));
if (registration.secArchiveReceiptSha256) {
  const receipt = registry.replace(/-registration\.json$/, "-sec-receipt.json");
  assert.equal(digest(receipt), registration.secArchiveReceiptSha256);
  const archive = read(receipt);
  assert.deepEqual(archive.formation, registration.formationCutoff);
  assert.deepEqual(staged.archiveHashes, Object.fromEntries(archive.compactArchives.map(({ quarter, subsetSha256 }) =>
    [quarter + ".zip", subsetSha256])));
}

const funds = ["SPY", "MDY", "IJR"].filter((fund) => Object.hasOwn(registration.funds, fund));
assert.ok(funds.length && funds.length === Object.keys(registration.funds).length);
const horizons = [1, 3];
const cashFields = ["forecastCash", "persistenceCash", "normalizedCash"];
const models = ["incumbent", "persistence", "normalized"];
const modeledIssuers = new Set();
const cohortScores = {};
const formations = {};
let engineSha256;
for (const fund of funds) {
  const root = join(directory, `${fund}-freeze`);
  const forecastPath = join(root, "fundamental-forecasts.json");
  const manifestPath = join(root, "manifest.json");
  const receiptPath = join(root, "receipt.json");
  const manifest = read(manifestPath);
  const forecasts = read(forecastPath);
  const expected = registration.funds[fund];
  assert.equal(manifest.registrationSha256, expected.formationRegistrationSha256);
  assert.equal(digest(join(directory, fund, "registration.json")), expected.formationRegistrationSha256);
  assert.equal(manifest.rosterSha256, expected.formationRegistration.rosterSha256);
  assert.equal(manifest.auditSha256, expected.formationRegistration.decisionInputsSha256);
  assert.equal(manifest.evidenceSha256, digest(join(root, "evidence.jsonl")));
  assert.equal(manifest.artifacts["decisions.jsonl"], digest(join(root, "decisions.jsonl")));
  assert.equal(forecasts.decisionLedgerSha256, manifest.artifacts["decisions.jsonl"]);
  assert.equal(forecasts.rows.length, expected.originalHoldings);
  assert.equal(forecasts.decisionDate, registration.formationCutoff.date);
  engineSha256 ??= manifest.engine.sha256;
  assert.equal(manifest.engine.sha256, engineSha256);
  assert.equal(digest(join(root, "engine.json.gz")), engineSha256);
  const complete = forecasts.rows.filter(({ issuerId, anchor, paths }) => issuerId && anchor?.revenuePerShare > 0 &&
    horizons.every((horizon) => paths.some((path) => path.horizon === horizon && cashFields.every((field) => Number.isFinite(path[field])))));
  assert.ok(complete.length > 0);
  for (const { issuerId } of complete) {
    assert.ok(!modeledIssuers.has(issuerId), `Repeated issuer across registered sizes: ${issuerId}`);
    modeledIssuers.add(issuerId);
  }
  const receipt = { registrationSha256, decision: registration.formationCutoff, forecastSha256: digest(forecastPath),
    manifestSha256: digest(manifestPath), frozenAt: forecasts.createdAt, engineSha256, originalHoldings: forecasts.rows.length,
    completeCashForecastIssuersAtBothHorizons: complete.length, coverage: manifest.coverage };
  formations[fund] = receipt;
  if (mode === "freeze") {
    writeFileSync(receiptPath, JSON.stringify(receipt) + "\n", { flag: "wx" });
    continue;
  }
  assert.deepEqual(read(receiptPath), receipt);
  const originalOutcomes = join(directory, `${fund}-outcomes`);
  const outcomeRoot = extended ? join(extendedOutcomes, fund) : originalOutcomes;
  const scorePath = join(outcomeRoot, "score.json");
  const score = read(scorePath);
  assert.equal(score.forecastReceiptSha256, digest(receiptPath));
  assert.equal(score.splitScreen.sha256, registration.splitArchiveSha256);
  assert.equal(score.splitScreen.sha256, digest(join(outcomeRoot, "market-objects", "split-vintage.csv")));
  const matched = extended ? score.countAllHorizons : score.countBothHorizons;
  const reportHorizons = extended ? extension.horizons : horizons;
  assert.deepEqual(score.horizons.map(({ horizon }) => horizon), reportHorizons);
  assert.ok(matched <= complete.length);
  if (extension) {
    assert.equal(score.fiveYearRegistrationSha256, extensionSha256);
    const original = read(join(originalOutcomes, "score.json"));
    assert.ok(matched <= original.countBothHorizons);
    for (const [index, { horizon, scoreSha256 }] of original.horizons.entries()) {
      assert.equal(score.horizons[index].scoreSha256, scoreSha256);
      assert.equal(score.collectionPins[horizon], original.collectionPins[horizon]);
    }
  }
  cohortScores[fund] = { availableFilingsSources: Object.keys(score.sourcePins).length, scoreSha256: digest(scorePath),
    commonCashIssuers: matched, ...(extension ? { clearsMatchedCoverageFloor: matched >= extension.minimumMatchedIssuersPerCapitalizationBand } : {}),
    horizons: score.horizons.map(({ horizon, metrics, matchedCash, scoreSha256 }) => {
      const cash = metrics["cash-flow-per-share"];
      const collection = digest(join(outcomeRoot, `year-${horizon}`, "receipts.json"));
      assert.equal(score.collectionPins[horizon], collection);
      assert.equal(matchedCash.issuers, matched);
      return { horizon, availableCashIssuers: cash.pairedRows, availableRevenueIssuers: metrics.revenue.pairedRows,
        availableCashMae: Object.fromEntries(models.map((model) => [model, cash[model]?.maePctOfFormationScale ?? null])),
        sameIssuerCashMae: Object.fromEntries(models.map((model) => [model, matchedCash[model]])),
        singleIssuerOmissionsWithPersistenceAheadOfIncumbent: matchedCash.leaveOneOutPersistenceWins,
        cashWithholdingReasons: cash.withheldActuals, collectionReceiptSha256: collection, reproducibleHorizonScoreSha256: scoreSha256 };
    }) };
}

console.log(JSON.stringify({ schemaVersion: 1, registrationSha256, formation: registration.formationCutoff,
  engineSha256, formationFinancials: { receiptSha256: digest(stage), candidateIssuers: Object.keys(staged.sources).length + staged.missing.length,
    scopedFiles: Object.keys(staged.sources).length, newPublicReads: Object.keys(staged.publicSources).length },
  formations, ...(extension ? { extensionSha256, horizons: extension.horizons } : {}),
  ...(mode !== "freeze" ? { cohortScores } : {}) }, null, 2));
