import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { collectSecCheckpoint, createResearchEdgarDownload, type Target } from "./valuation-research-sec-checkpoints.ts";

const [freeze, output, mode] = process.argv.slice(2);
assert.ok(freeze && output && (!mode || mode === "--small-cap"),
  "Supply the registered freeze, a new private outcome directory and optional --small-cap.");
const cohort = mode === "--small-cap" ? "ijr-2023q3" : "mdy-2023q3";
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const registrationBytes = readFileSync(join(freeze, "registration.json"));
const registration = JSON.parse(registrationBytes.toString("utf8")) as {
  registeredAt: string; decisionDate: string; horizon: 3; forecastSha256: string; registeredIssuers: number;
};
assert.deepEqual(registrationBytes, readFileSync(`research/valuation/cohorts/${cohort}/three-year-registration.json`));
assert.equal(registration.horizon, 3);
const bytes = readFileSync(join(freeze, "fundamental-forecasts.json"));
assert.equal(sha(bytes), registration.forecastSha256);
const forecast = JSON.parse(bytes.toString("utf8")) as {
  decisionLedgerSha256: string; decisionDate: string;
  rows: { securityId: string; issuerId: string | null; anchor: Target["anchor"] | null }[];
};
assert.equal(forecast.decisionDate, registration.decisionDate);
const targets = forecast.rows.flatMap(({ securityId, issuerId, anchor }) => issuerId && anchor ?
  [{ securityId, issuerId, anchor }] : []);
assert.equal(targets.length, registration.registeredIssuers);

mkdirSync(output);
const objects = join(output, "original-objects");
mkdirSync(objects);
const collection = await collectSecCheckpoint({
  targets, horizon: 3, formationDate: forecast.decisionDate, observedAt: registration.registeredAt,
  directory: output, download: createResearchEdgarDownload("AmberStocks research@amberstocks.com"),
  retainOriginal(bytes) {
    const name = join(objects, sha(bytes));
    try {
      writeFileSync(name, bytes, { flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !readFileSync(name).equals(bytes)) throw error;
    }
  },
});
const receipt = {
  registrationSha256: sha(registrationBytes),
  decisionLedgerSha256: forecast.decisionLedgerSha256,
  observedAt: registration.registeredAt,
  results: Object.fromEntries(collection.receipt.map((entry) => {
    const filed = collection.rows.find(({ actuals, securityId }) => actuals &&
      targets.some((target) => target.issuerId === entry.issuerId && target.securityId === securityId));
    return [entry.issuerId, { status: filed ? "available" : entry.status,
      sources: filed?.actuals?.filings.map(({ name }) => name) ?? [], originalEvidence: entry.evidence,
      targetAccessions: entry.targetAccessions, detail: entry.detail }];
  })),
};
writeFileSync(join(output, "receipts.json"), JSON.stringify(receipt, null, 2) + "\n", { flag: "wx" });
console.log(JSON.stringify(collection.issuerStatuses));
