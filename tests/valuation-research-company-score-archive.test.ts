import { existsSync } from "node:fs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { companyConfirmationOpening, firstCompanyConfirmationScore, openCompanyConfirmation, recordFirstCompanyConfirmationScore }
  from "../scripts/valuation-research-company-confirmation.ts";
import { outcomeScope } from "../scripts/valuation-research-company-outcome-cohorts.ts";
import { loadCompanyScore, retainCompanyScoreReceipt } from "../scripts/valuation-research-company-score-archive.ts";
import { cacheHostedSource } from "../scripts/valuation-research-hosted-source.ts";
const privateFixtureAvailable = existsSync(new URL("../research/valuation/fair-value-broad-december-2021-registration.json", import.meta.url));

const encode = (value: unknown) => Buffer.from(JSON.stringify(value) + "\n");

test("a score receipt retains the original bytes and enforces the custody and close of its own cohort", { skip: privateFixtureAvailable ? false : "Requires the private research packet" }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "amber-company-score-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const clock = t.mock.method(Date, "now", () => Date.parse("2027-01-02T00:00:00Z"));
  const cache = process.env.AMBER_RESEARCH_ARCHIVE_CACHE, mode = process.env.AMBER_RESEARCH_ARCHIVE_MODE;
  process.env.AMBER_RESEARCH_ARCHIVE_CACHE = directory;
  process.env.AMBER_RESEARCH_ARCHIVE_MODE = "offline";
  t.after(() => {
    if (cache === undefined) delete process.env.AMBER_RESEARCH_ARCHIVE_CACHE;
    else process.env.AMBER_RESEARCH_ARCHIVE_CACHE = cache;
    if (mode === undefined) delete process.env.AMBER_RESEARCH_ARCHIVE_MODE;
    else process.env.AMBER_RESEARCH_ARCHIVE_MODE = mode;
  });

  const cohort = "december-2021", rehearsal = false;
  const { identity, closeAt } = outcomeScope(cohort, rehearsal);
  const forecastSha256 = "a".repeat(64);
  const score = encode({ ...identity, forecastSha256, scope: "frozen prospective outcome comparison" });
  const emptyLedger = await cacheHostedSource(encode({ reservations: {} }));
  const receipt = { version: 1 as const, kind: "company-outcome-score" as const, cohort, rehearsal, identity,
    marketCheckpointSha256: "b".repeat(64), forecastSha256, scoreSha256: await cacheHostedSource(score),
    ledgerSha256: emptyLedger, historySha256: emptyLedger,
    decisionRegistrationSha256: await cacheHostedSource(encode({ candidate: "equalBlendCappedAt40Pct" })) };
  const receiptSha256 = await cacheHostedSource(encode(receipt));
  const original = await loadCompanyScore(receiptSha256);
  assert.deepEqual(original.score, score);
  const expected = { cohort, rehearsal, decisionRegistrationSha256: receipt.decisionRegistrationSha256 };
  await assert.rejects(loadCompanyScore(receiptSha256, { ...expected, cohort: "june-2022" }), /another cohort/);
  await assert.rejects(loadCompanyScore(receiptSha256, { ...expected, rehearsal: true }), /another review mode/);
  await assert.rejects(loadCompanyScore(receiptSha256, { ...expected, decisionRegistrationSha256: "d".repeat(64) }), /different decision registration/);
  retainCompanyScoreReceipt(directory, { receiptSha256, receipt });
  retainCompanyScoreReceipt(directory, { receiptSha256, receipt });
  assert.deepEqual(readFileSync(join(directory, `score-${receiptSha256}.json`)), encode(receipt));

  const openingSha256 = openCompanyConfirmation(directory, cohort, {
    "forecast.json": forecastSha256,
    "forward-decision-registration": receipt.decisionRegistrationSha256,
    "incremental-margin.json": "e".repeat(64),
  });
  const opening = companyConfirmationOpening(directory, cohort);
  assert.equal(await cacheHostedSource(opening), openingSha256);
  const withOpening = { ...receipt, confirmationOpeningSha256: openingSha256, scoreSha256: await cacheHostedSource(
    encode({ ...JSON.parse(score.toString("utf8")), confirmationOpeningSha256: openingSha256 })) };
  const first = await cacheHostedSource(encode(withOpening));
  assert.equal((await loadCompanyScore(first)).receipt.confirmationOpeningSha256, openingSha256);
  const revised = await cacheHostedSource(encode({ ...withOpening, marketCheckpointSha256: "f".repeat(64) }));
  await loadCompanyScore(revised);
  assert.equal(firstCompanyConfirmationScore(directory, cohort, openingSha256), undefined);
  assert.equal(recordFirstCompanyConfirmationScore(directory, cohort, openingSha256, first), first);
  assert.equal(recordFirstCompanyConfirmationScore(directory, cohort, openingSha256, revised), first);
  assert.equal(firstCompanyConfirmationScore(directory, cohort, openingSha256), first);
  await assert.rejects(loadCompanyScore(await cacheHostedSource(encode({
    ...withOpening, scoreSha256: receipt.scoreSha256,
  }))), /Expected values to be strictly equal/);

  clock.mock.mockImplementation(() => Date.parse("2027-01-02T00:00:30Z"));
  const sameInputs = { "forecast.json": forecastSha256, "forward-decision-registration": receipt.decisionRegistrationSha256,
    "incremental-margin.json": "e".repeat(64) };
  assert.equal(openCompanyConfirmation(directory, cohort, sameInputs), openingSha256);
  assert.throws(() => openCompanyConfirmation(directory, cohort, { ...sameInputs, "incremental-margin.json": "0".repeat(64) }),
    /already opened with a different set of registered inputs/);

  const ledgerSha256 = await cacheHostedSource(encode({ reservations: { protected: {
    from: identity.formation, through: identity.terminal, digest: "c".repeat(64), status: "sealed",
  } } }));
  const reserved = await cacheHostedSource(encode({ ...receipt, ledgerSha256 }));
  await assert.rejects(loadCompanyScore(reserved), /active reservation/);
  clock.mock.mockImplementation(() => Date.parse(closeAt) - 1);
  await assert.rejects(loadCompanyScore(receiptSha256), /close has not passed/);
  assert.throws(() => openCompanyConfirmation(directory, cohort, sameInputs), /close has not passed/);
});
