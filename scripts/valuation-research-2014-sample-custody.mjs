import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

const [privateArchive] = process.argv.slice(2);
assert.ok(privateArchive, "Supply the private valuation research archive root.");
const research = new URL("../research/valuation/", import.meta.url);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const read = (file, expected) => {
  const bytes = readFileSync(file);
  if (expected) assert.equal(sha256(bytes), expected, "The archived evidence digest changed.");
  return bytes;
};
const json = (file, expected) => JSON.parse(read(file, expected));
const tracked = (name) => new URL(name, research);
const object = (digest) => {
  assert.match(digest, /^[a-f0-9]{64}$/);
  return read(join(privateArchive, "snapshots", "objects", digest), digest);
};
const historyBytes = read(tracked("history.json"));
const history = JSON.parse(historyBytes);
const { midcap, recent, "earlier-large-cap": earlier } = history.reservations;
assert.equal(midcap.status, "sealed");
assert.equal(recent.status, "spent");
assert.equal(earlier.status, "claimed-unresolved");

const originalChecksums = object(history.artifacts["holdout-validation/original-holdouts.sha256"]);
const originalReservations = JSON.parse(object(history.artifacts["original-shareholder-reservations.json"]));
assert.equal(originalReservations.midcap.sha256, midcap.digest);
assert.equal(originalReservations.recent.sha256, recent.digest);
const checksumFor = (file) => {
  const line = originalChecksums.toString("utf8").split("\n").find((line) => line.endsWith("  .valuation-backtest/" + file));
  assert.ok(line, "The original holdout manifest must identify the archived file.");
  const digest = line.split(" ", 1)[0];
  assert.match(digest, /^[a-f0-9]{64}$/);
  return digest;
};
const midSamplePath = "holdouts/shareholder-returns/midcap/sample.json";
const recentSamplePath = "holdouts/shareholder-returns/recent/sample.json";
const recentPanelPath = "holdouts/shareholder-returns/recent/panel.json";
assert.equal(checksumFor(recentPanelPath), recent.digest);
assert.equal(checksumFor("holdouts/shareholder-returns/midcap/panel.json"), midcap.digest);
const issuerId = (value) => {
  const cik = String(value);
  assert.match(cik, /^\d{1,10}$/);
  assert.ok(Number(cik) > 0, "An issuer identity needs a positive SEC identifier.");
  return cik.padStart(10, "0");
};
const identityPairs = (sample, dates) => {
  assert.deepEqual(sample.dates, dates);
  const issuers = new Set();
  const pairs = new Set();
  for (const company of sample.companies) {
    const issuer = issuerId(company.cik);
    assert.ok(!issuers.has(issuer), "The sample repeats an issuer.");
    issuers.add(issuer);
    for (const date of company.dates) {
      assert.ok(dates.includes(date) && sample.cohortUniverse[date].includes(company.ticker));
      assert.ok(!pairs.has(`${issuer}/${date}`), "The sample repeats an issuer and formation.");
      pairs.add(`${issuer}/${date}`);
    }
  }
  return { issuers, pairs };
};
const recentSample = identityPairs(json(join(privateArchive, recentSamplePath), checksumFor(recentSamplePath)), recent.formationDates);
const midSample = identityPairs(json(join(privateArchive, midSamplePath), checksumFor(midSamplePath)), midcap.formationDates);
const recentRows = json(join(privateArchive, recentPanelPath), recent.digest).panel;
const consumedIssuers = new Set(recentRows.map(({ snapshot }) => issuerId(snapshot.cik)));
const consumedPairs = new Set(recentRows.map(({ snapshot, formation }) => `${issuerId(snapshot.cik)}/${formation}`));
assert.equal(consumedIssuers.size, originalReservations.recent.issuers);
assert.equal(consumedPairs.size, originalReservations.recent.observations);
assert.ok([...consumedPairs].every((key) => recentSample.pairs.has(key)), "The spent sample does not cover the consumed issuer-formation rows.");

const indexReceipt = json(tracked(history.issuerPeriodEvidence.path), history.issuerPeriodEvidence.sha256);
const index = indexReceipt.fullIndex;
const raw = gunzipSync(object(index.sha256));
assert.equal(sha256(raw), index.uncompressedSha256);
const panelIndex = JSON.parse(raw).panels;
assert.equal(panelIndex.length, index.panels);
const unscored = new Set([midcap.digest, earlier.digest]);
assert.ok(panelIndex.every(({ status }) => !unscored.has(status.sha256)), "Keep protected panels out of the historical exposure index.");
const overlaps = (a, b) => a.from <= b.through && b.from <= a.through;
const priorMdyIssuers = new Set(panelIndex.filter(({ status }) => status.source.endsWith("/earlier-mdy-seven-year.json"))
  .flatMap(({ rows }) => rows.filter(({ issuer, labels }) => issuer && labels.some((label) => overlaps(label, midcap)))
    .map(({ issuer }) => issuerId(issuer))));
assert.equal(priorMdyIssuers.size, indexReceipt.unresolved.sealedMidcap.publicMdyIssuerCount);
const overlapCount = (issuers) => [...issuers].filter((issuer) => midSample.issuers.has(issuer)).length;
const receiptFile = tracked("operating-size-horizons-2014q3-formation.json");
const receipt = json(receiptFile);
const registration = json(tracked("operating-size-horizons-2014q3-registration.json"), receipt.registrationSha256);
const cohorts = Object.fromEntries(Object.entries(receipt.cohorts).map(([fund, stage]) => {
  const forecast = json(join(privateArchive, "operating-size-horizons-2014q3", fund + "-freeze", "fundamental-forecasts.json"),
    stage.forecastSha256);
  assert.equal(forecast.decisionDate, receipt.formationDate);
  const eligible = forecast.rows.filter(({ issuerId, anchor, paths }) => issuerId && anchor?.revenuePerShare > 0 &&
    [1, 3].every((horizon) => paths.some((path) => path.horizon === horizon &&
      ["forecastCash", "persistenceCash", "normalizedCash"].every((metric) => Number.isFinite(path[metric])))));
  const issuers = new Set(eligible.map(({ issuerId: id }) => issuerId(id)));
  assert.equal(issuers.size, eligible.length);
  assert.equal(issuers.size, stage.completeCashForecastIssuersAtBothHorizons);
  const shared = overlapCount(issuers);
  return [fund, { frozenEligibleIssuers: issuers.size, alsoIn2012InputSample: shared, outside2012InputSample: issuers.size - shared }];
}));
const windows = [registration.firstYearAvailabilityThrough, registration.thirdYearAvailabilityThrough].map((through, index) => {
  const window = { from: receipt.formationDate, through };
  return { horizon: index === 0 ? 1 : 3, ...window,
    overlappingProtectedReservations: Object.entries(history.reservations)
      .filter(([, reserve]) => reserve.status !== "spent" && overlaps(window, reserve)).map(([name]) => name) };
});

console.log(JSON.stringify({
  schemaVersion: 1, scope: "Identity and calendar audit of the original reserve sample and already-frozen 2014 forecasts.",
  historySha256: sha256(historyBytes), issuerPeriodIndexSha256: index.sha256, formationReceiptSha256: sha256(read(receiptFile)),
  preservedMidcapPanelSha256: midcap.digest, originalMidcapSampleSha256: checksumFor(midSamplePath),
  midcap: { sampledIssuers: midSample.issuers.size, sampledIssuerFormationPairs: midSample.pairs.size,
    reservedIssuers: originalReservations.midcap.issuers, reservedObservations: originalReservations.midcap.observations },
  spentSampleCheck: { sampleSha256: checksumFor(recentSamplePath), panelSha256: recent.digest,
    sampledIssuers: recentSample.issuers.size, sampledIssuerFormationPairs: recentSample.pairs.size,
    consumedIssuersReconciled: consumedIssuers.size, consumedIssuerFormationPairsReconciled: consumedPairs.size },
  publicJanuary2012Mdy: { issuersWithOverlappingLabels: priorMdyIssuers.size, alsoIn2012InputSample: overlapCount(priorMdyIssuers) },
  earlierClaim: { ...earlier }, cohorts, windows,
  outcomeIntake: "withheld-pending-reservation-custody",
}, null, 2));
