import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

const research = "research/valuation";
const store = ".valuation-backtest/snapshots/objects";
const capexTag = "PaymentsToAcquirePropertyPlantAndEquipment";
const output = join(research, "capex-coverage-receipt.json");
const [mode = "verify"] = process.argv.slice(2);
if (!["verify", "write"].includes(mode) || process.argv.length > 3) {
  throw new Error("Use valuation-research-capex-coverage.mjs [verify|write].");
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
function object(digest) {
  assert.match(digest, /^[a-f0-9]{64}$/);
  const bytes = readFileSync(join(store, digest));
  assert.equal(sha256(bytes), digest);
  return bytes;
}

const cashInput = readFileSync(join(research, "cash-statement-input-receipt.json"));
const cash = JSON.parse(cashInput);
const fiscal = JSON.parse(gunzipSync(object(cash.detail.sha256)));
const inputReceipt = readFileSync(join(research, "reinvestment-input-receipt.json"));
assert.equal(sha256(inputReceipt), cash.inputReceiptSha256);
const inputs = JSON.parse(inputReceipt).formations;
const floorInput = readFileSync(join(research, "formation-floor-receipt.json"));
const development = JSON.parse(floorInput);
assert.deepEqual(fiscal.map(({ formation }) => formation), development.formations.map(({ formation }) => formation));

const formations = development.formations.map(({ formation, receipt, receiptSha256, scoreSha256 }, index) => {
  const existing = readFileSync(join(research, receipt));
  assert.equal(sha256(existing), receiptSha256);
  const pairedReceipt = JSON.parse(existing);
  const scores = JSON.parse(object(scoreSha256));
  assert.equal(scores.decisionDate, formation);
  assert.equal(scores.forecastSha256, pairedReceipt.forecastSha256);
  const forecast = JSON.parse(object(scores.forecastSha256));
  assert.equal(forecast.decisionDate, formation);
  const bySecurity = new Map(forecast.rows.map((row) => [row.securityId, row]));
  const evidence = new Map(object(inputs[index].evidenceSha256).toString("utf8").trim().split("\n")
    .map((line) => JSON.parse(line)).map(({ securityId, annuals }) => [securityId, annuals?.at(-1)]));
  const source = fiscal[index];
  const issuers = new Set(source.histories.filter(({ periods, capexCovered }) => capexCovered && periods.every((period) => {
    const candidates = period.values.filter(({ tag, taxonomy, amount, line }) => tag === capexTag && taxonomy.startsWith("us-gaap/") &&
      line > period.totalLine && amount === -period.reportedCapex * 1e6);
    return candidates.length === 1;
  })).map(({ issuerId }) => issuerId));
  const horizons = [1, 3, 5].map((horizon) => {
    const dates = new Map();
    for (const row of scores.rows) {
      if (!issuers.has(row.issuerId)) continue;
      const original = bySecurity.get(row.securityId);
      const latest = evidence.get(row.securityId);
      const formationCapex = latest?.evidence.capex;
      const path = original?.paths.find((step) => step.horizon === horizon);
      const actual = row.actuals.find((step) => step.horizon === horizon);
      if (original?.issuerId !== row.issuerId || original.stage !== "positive-cash-flow" || !(original.anchor?.revenuePerShare > 0) ||
          latest?.periodEndDate !== original.anchor.periodEnd || formationCapex?.length !== (latest.fiscalYear === "TTM" ? 3 : 1) ||
          formationCapex.some(({ tag, filedAt }) => tag !== capexTag || !(Date.parse(filedAt) < Date.parse(inputs[index].decisionAt))) ||
          path?.forecastCash == null || path.normalizedCash == null || path.persistenceCash == null ||
          !actual?.target || actual.shareWithholding || actual.scopeChanged || actual.actualSharesInFormationUnits == null ||
          actual.facts?.capex?.length !== (actual.mode === "TTM" ? 3 : 1) ||
          actual.facts?.capex?.some(({ tag }) => tag !== capexTag)) continue;
      assert.ok(Date.parse(actual.target.acceptedAt) > Date.parse(formation));
      assert.ok(!dates.has(row.issuerId), `Duplicate issuer in ${formation} at ${horizon} years.`);
      dates.set(row.issuerId, actual.target.acceptedAt);
    }
    return { horizon, pairedIssuers: dates.size, latestAcceptance: [...dates.values()].sort().at(-1) ?? null };
  });
  return { formation, scoreSha256, formationIssuerHistories: issuers.size, horizons };
});
const endOfEarlyLabels = formations.slice(0, 4).map(({ horizons }) => horizons.find(({ horizon }) => horizon === 5).latestAcceptance)
  .filter(Boolean).sort().at(-1);
const result = {
  schemaVersion: 1, statementsReceiptSha256: sha256(cashInput), formationFloorSha256: sha256(floorInput),
  method: "Availability only for the same USD property, plant and equipment purchase tag over three frozen annual periods, the current formation period and the first-reported future fiscal or trailing-twelve-month target. Apply the archived share and documented scope checks. Broader comparability of operating earnings, taxes or cash-flow classifications requires separate review.",
  formations,
  minimumFiveYearMatchedIssuers: Math.min(...formations.map(({ horizons }) => horizons.find(({ horizon }) => horizon === 5).pairedIssuers)),
  firstBlockFiveYearFinalAcceptance: endOfEarlyLabels,
  blocksDisjoint: !!endOfEarlyLabels && endOfEarlyLabels < `${formations[4].formation}T00:00:00.000Z`,
};
const encoded = JSON.stringify(result, null, 2) + "\n";
if (mode === "write") writeFileSync(output, encoded, { flag: "wx" });
else assert.equal(readFileSync(output, "utf8"), encoded);
console.log(JSON.stringify({ minimumFiveYearMatchedIssuers: result.minimumFiveYearMatchedIssuers, blocksDisjoint: result.blocksDisjoint }));
