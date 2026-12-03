import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readCompanyConfirmation } from "./valuation-research-company-confirmation.ts";
import { outcomeScope, type OutcomeIdentity } from "./valuation-research-company-outcome-cohorts.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { withHostedSources } from "./valuation-research-hosted-source.ts";
import { custody } from "./valuation-research-seven-year-readiness.ts";

type Receipt = { version: 1; kind: "company-outcome-score"; cohort: string; rehearsal: boolean;
  identity: OutcomeIdentity; marketCheckpointSha256: string; forecastSha256: string;
  scoreSha256: string; ledgerSha256: string; historySha256: string; decisionRegistrationSha256: string;
  confirmationOpeningSha256?: string };
type Inputs = { score: Buffer; ledger: Buffer; history: Buffer; decisionRegistration: Buffer; confirmationOpening?: Buffer };
type Context = Pick<Receipt, "cohort" | "rehearsal" | "marketCheckpointSha256">;
const digest = /^[a-f0-9]{64}$/;
const receiptBytes = (receipt: Receipt) => Buffer.from(JSON.stringify(receipt) + "\n");

function validateContext({ cohort, rehearsal, marketCheckpointSha256 }: Context) {
  assert.equal(typeof rehearsal, "boolean");
  assert.match(marketCheckpointSha256, digest);
  const { identity, closeAt } = outcomeScope(cohort, rehearsal);
  assert.ok(Date.now() > Date.parse(closeAt), "The registered outcome close has not passed.");
  return identity;
}

function scoreReceipt(context: Context, { score, ledger, history, decisionRegistration, confirmationOpening }: Inputs): Receipt {
  const identity = validateContext(context);
  const json = (bytes: Buffer) => JSON.parse(bytes.toString("utf8"));
  const conflicts = custody(json(history), json(ledger), { from: identity.formation, through: identity.terminal });
  assert.deepEqual(conflicts, [], "The scoring ledger has an active reservation on this window.");
  const report = json(score);
  for (const key of Object.keys(identity) as (keyof OutcomeIdentity)[]) assert.equal(report[key], identity[key]);
  assert.equal(report.scope, context.rehearsal ? "matured development rehearsal" : "frozen prospective outcome comparison");
  assert.match(report.forecastSha256, digest);
  const decisionRegistrationSha256 = sha256(decisionRegistration);
  const confirmationOpeningSha256 = confirmationOpening ? sha256(confirmationOpening) : undefined;
  assert.equal(report.confirmationOpeningSha256, confirmationOpeningSha256);
  if (confirmationOpening) {
    assert.equal(context.rehearsal, false);
    const opening = readCompanyConfirmation(confirmationOpening, context.cohort);
    assert.equal(opening.inputs["forecast.json"], report.forecastSha256);
    assert.equal(opening.inputs["forward-decision-registration"], decisionRegistrationSha256);
  }
  return { version: 1, kind: "company-outcome-score", ...context, identity, forecastSha256: report.forecastSha256,
    scoreSha256: sha256(score), ledgerSha256: sha256(ledger), historySha256: sha256(history),
    decisionRegistrationSha256, ...(confirmationOpeningSha256 ? { confirmationOpeningSha256 } : {}) };
}

export async function saveCompanyScore(context: Context, inputs: Inputs) {
  const receipt = scoreReceipt(context, inputs);
  return withHostedSources(async store => {
    // Write the receipt last so its digest is usable only after every input is retained.
    for (const bytes of Object.values(inputs)) if (bytes) await store.save(bytes);
    const receiptSha256 = await store.save(receiptBytes(receipt));
    return { receiptSha256, receipt };
  });
}

export function retainCompanyScoreReceipt(directory: string, { receiptSha256, receipt }: Awaited<ReturnType<typeof saveCompanyScore>>) {
  const bytes = receiptBytes(receipt);
  assert.equal(sha256(bytes), receiptSha256);
  const temporary = mkdtempSync(join(directory, ".score-receipt-"));
  try {
    const file = join(temporary, "receipt.json");
    writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
    renameSync(file, join(directory, `score-${receiptSha256}.json`));
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

export async function loadCompanyScore(receiptSha256: string, expected?: Pick<Receipt, "cohort" | "rehearsal" | "decisionRegistrationSha256">) {
  return withHostedSources(async store => {
    const receipt = JSON.parse((await store.load(receiptSha256)).toString("utf8")) as Receipt;
    assert.equal(receipt.version, 1);
    assert.equal(receipt.kind, "company-outcome-score");
    const { cohort, rehearsal, marketCheckpointSha256 } = receipt;
    if (expected) {
      assert.equal(cohort, expected.cohort, "Score receipt belongs to another cohort.");
      assert.equal(rehearsal, expected.rehearsal, "Score receipt belongs to another review mode.");
      assert.equal(receipt.decisionRegistrationSha256, expected.decisionRegistrationSha256,
        "Score receipt was recorded under a different decision registration.");
    }
    const context = { cohort, rehearsal, marketCheckpointSha256 };
    assert.deepEqual(receipt.identity, validateContext(context));
    const [score, ledger, history, decisionRegistration] = await Promise.all([
      store.load(receipt.scoreSha256), store.load(receipt.ledgerSha256), store.load(receipt.historySha256),
      store.load(receipt.decisionRegistrationSha256),
    ]);
    const confirmationOpening = receipt.confirmationOpeningSha256 ? await store.load(receipt.confirmationOpeningSha256) : undefined;
    assert.deepEqual(receipt, scoreReceipt(context, { score, ledger, history, decisionRegistration, confirmationOpening }));
    return { receipt, score };
  });
}
