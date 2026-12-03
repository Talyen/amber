import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const [archive, study] = process.argv.slice(2);
assert.ok(archive && study, "Supply the private archive and the September 2014 comparison directory.");
const tracked = "research/valuation";
const digest = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
function read(file, expected) {
  if (expected) assert.equal(digest(file), expected, file);
  return JSON.parse(readFileSync(file, "utf8"));
}
const registrationFile = join(tracked, "operating-size-horizons-2014q3-registration.json");
const registration = read(registrationFile);
const oldRoot = join(archive, "fundamentals-2014q3");
const olderManifest = read(join(oldRoot, "decision-frozen", "manifest.json"));
assert.equal(olderManifest.registrationSha256, registration.largeCapReference.registrationSha256);
const engine = olderManifest.engine.sha256;
const filingReceiptFile = join(study, "scoped-facts", "formation-facts-receipt.json");
const facts = read(filingReceiptFile);
assert.equal(facts.formation.date, registration.formationDate);
assert.equal(facts.auditSha256, digest(join(study, "paired-audits.json")));
const horizons = [1, 3];
const cashFields = ["forecastCash", "persistenceCash", "normalizedCash"];
const cohortIssuers = new Set();
const cohorts = {};
let largeForecasts;
for (const fund of ["IVV", "IJH", "IJR"]) {
  const root = join(study, `${fund}-freeze`);
  const manifestFile = join(root, "manifest.json");
  const manifest = read(manifestFile);
  const expected = fund === "IVV" ? registration.largeCapReference.comparisonRegistrationSha256 : registration.cohorts[fund].registrationSha256;
  assert.equal(manifest.registrationSha256, expected);
  assert.equal(digest(join(study, fund, "registration.json")), expected);
  assert.equal(manifest.engine.sha256, engine);
  assert.equal(digest(join(root, "engine.json.gz")), engine);
  assert.equal(manifest.evidenceSha256, digest(join(root, "evidence.jsonl")));
  const forecastFile = join(root, "fundamental-forecasts.json");
  const forecast = read(forecastFile);
  assert.equal(forecast.decisionDate, registration.formationDate);
  assert.equal(forecast.decisionLedgerSha256, digest(join(root, "decisions.jsonl")));
  assert.equal(forecast.rows.length, manifest.originalHoldings);
  const eligible = forecast.rows.filter(({ issuerId, anchor, paths }) => issuerId && anchor?.revenuePerShare > 0 &&
    horizons.every((horizon) => paths.some((path) => path.horizon === horizon && cashFields.every((field) => Number.isFinite(path[field])))));
  for (const { issuerId } of eligible) {
    assert.ok(!cohortIssuers.has(issuerId), `Issuer appears twice in the capitalization comparison: ${issuerId}`);
    cohortIssuers.add(issuerId);
  }
  if (fund === "IVV") largeForecasts = eligible;
  cohorts[fund] = { completeCashForecastIssuersAtBothHorizons: eligible.length, frozenAt: forecast.createdAt,
    manifestSha256: digest(manifestFile), forecastSha256: digest(forecastFile), ledgerSha256: forecast.decisionLedgerSha256,
    coverage: manifest.coverage };
}

const oldReceiptFile = join(tracked, "cohorts", "ivv-2014q3", "cash-outcome-receipt.json");
const oldReceipt = read(oldReceiptFile);
const oldScore = read(join(oldRoot, "cash-score.json"), oldReceipt.report.sha256);
assert.equal(oldScore.forecastSha256, oldReceipt.forecastSha256);
assert.equal(oldScore.decisionDate, registration.formationDate);
const oldRows = new Map(oldScore.rows.map((row) => [row.securityId, row]));
const cutoffs = [registration.firstYearAvailabilityThrough, registration.thirdYearAvailabilityThrough];
const dayInNewYork = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York", dateStyle: "short" });
const errors = horizons.map((horizon, index) => new Map(largeForecasts.flatMap(({ issuerId, securityId, paths, anchor }) => {
  const row = oldRows.get(securityId);
  assert.equal(row?.issuerId, issuerId);
  assert.deepEqual(row.anchor, anchor);
  assert.deepEqual(row.paths, paths);
  const actual = row.actuals.find((item) => item.horizon === horizon);
  const value = actual?.cashFlowPerFormationShare;
  if (!Number.isFinite(value) || [actual.target, actual.annual].some((filing) => filing &&
    (filing.filed > cutoffs[index] || dayInNewYork.format(new Date(filing.acceptedAt)) > cutoffs[index]))) return [];
  const period = paths.find((path) => path.horizon === horizon);
  return [[issuerId, cashFields.map((field) => 100 * Math.abs(period[field] - value) / anchor.revenuePerShare)]];
})));
const common = [...errors[0].keys()].filter((issuerId) => errors[1].has(issuerId)).sort();
assert.ok(common.length > 1);
const cashModels = ["incumbent", "persistence", "normalized"];
const largeCapDevelopmentReplay = { reportSha256: oldReceipt.report.sha256, receiptSha256: digest(oldReceiptFile),
  sameIssuerCount: common.length, horizons: horizons.map((horizon, index) => ({ horizon, reportedThrough: cutoffs[index],
    availableCashIssuers: errors[index].size, sameIssuerMeanAbsoluteErrorPctOfFormationRevenuePerShare: Object.fromEntries(
      cashModels.map((name, model) => [name, common.reduce((sum, issuer) => sum + errors[index].get(issuer)[model], 0) / common.length])),
  })) };
const evidenceIndex = join(tracked, "issuer-period-receipt.json");
const history = read(join(tracked, "history.json"));
const custody = read(evidenceIndex, history.issuerPeriodEvidence.sha256);
assert.equal(custody.unresolved.sealedMidcap.status, "sealed");
console.log(JSON.stringify({ schemaVersion: 1, formationDate: registration.formationDate, registrationSha256: digest(registrationFile),
  referenceEngineSha256: engine, formationCompanyFacts: { scopedFiles: Object.keys(facts.sources).length,
    registeredIssuers: Object.keys(facts.sources).length + facts.missing.length, newPublicReads: Object.keys(facts.publicSources).length,
    receiptSha256: digest(filingReceiptFile) }, cohorts, largeCapDevelopmentReplay,
  newOutcomeIntake: "The IVV replay uses the already scored development report. No new IJH or IJR outcomes were collected.",
  issuerPeriodEvidenceSha256: digest(evidenceIndex), protectedMidCapOverlapStatus: custody.unresolved.sealedMidcap.overlapWithReservedIssuerIdentities,
}, null, 2));
