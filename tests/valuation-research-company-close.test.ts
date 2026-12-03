import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { collectOutcomeCheckpoint } from "../scripts/valuation-research-company-close.ts";
import { companyConfirmationOpening, firstCompanyConfirmationScore, openCompanyConfirmation, recordFirstCompanyConfirmationScore }
  from "../scripts/valuation-research-company-confirmation.ts";
import { outcomeScope } from "../scripts/valuation-research-company-outcome-cohorts.ts";
import { partialMarketCheckpointFile, resumeMarketCheckpoint, type MarketCheckpointRevision }
  from "../scripts/valuation-research-company-market-checkpoint.ts";
import { makeCompanyReviewHandoff, restoreCompanyReviewHandoff } from "../scripts/valuation-research-company-review-handoff.ts";
import { cacheHostedSource } from "../scripts/valuation-research-hosted-source.ts";
const privateFixtureAvailable = existsSync(new URL("../research/valuation/fair-value-broad-december-2021-registration.json", import.meta.url));

test("registered company close retries earnings without replacing archived market evidence", { skip: privateFixtureAvailable ? false : "Requires the private research packet" }, async (t) => {
  const cohort = "december-2021";
  const { identity, closeAt } = outcomeScope(cohort, false);
  const directory = mkdtempSync(join(tmpdir(), "amber-company-close-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const clock = t.mock.timers;
  clock.enable({ apis: ["Date"], now: new Date(closeAt) });
  const hits: string[] = [];
  let ready = false;
  let filingCount: number | undefined;
  let archiveFails = false;
  const checkpoints = ["a", "b", "c"].map(character => character.repeat(64));
  const collectors = {
    async market(name: string, folder: string) {
      assert.equal(name, cohort);
      assert.equal(folder, join(directory, cohort));
      hits.push("market");
      return { funds: { ready, pending: ready ? [] : ["sp500.csv"] }, market: {
        corporateActionHeadlinesPendingThrough: ready ? null : "2027-01-15",
      } };
    },
    async earnings() {
      hits.push("earnings");
      if (filingCount === undefined) throw new Error("Filings temporarily unavailable");
      const pending: Record<string, string> = filingCount === 1 ? { missing: "pending" } : {};
      return { expected: 2, captured: filingCount, pending };
    },
    async archive(_name: string, _folder: string, previous?: MarketCheckpointRevision) {
      hits.push("archive");
      assert.deepEqual(previous, filingCount === undefined ? undefined : { kind: "earnings", digest: checkpoints[filingCount - 1] });
      if (archiveFails) throw new Error("Archive temporarily unavailable");
      return { identity, manifestSha256: checkpoints[filingCount ?? 0] };
    },
  };
  await assert.rejects(collectOutcomeCheckpoint(directory, cohort, identity, { sources: collectors }), /close has not passed/);
  assert.deepEqual(hits, []);
  assert.ok(!existsSync(join(directory, cohort)));

  clock.setTime(Date.parse(closeAt) + 1);
  assert.deepEqual(await collectOutcomeCheckpoint(directory, cohort, identity, { sources: collectors }), {
    status: "waiting-for-public-sources", pendingFundSources: ["sp500.csv"], headlinesPendingThrough: "2027-01-15",
  });
  assert.deepEqual(hits, ["market"]);
  assert.ok(!existsSync(join(directory, cohort, "checkpoint.json")));

  ready = true;
  const result = { status: "checkpoint-ready", checkpoint: checkpoints[0], earnings: { error: "Filings temporarily unavailable" } };
  assert.deepEqual(await collectOutcomeCheckpoint(directory, cohort, identity, { sources: collectors }), { ...result, reused: false });
  assert.deepEqual(hits, ["market", "market", "earnings", "archive"]);
  assert.deepEqual(await collectOutcomeCheckpoint(directory, cohort, identity, { sources: collectors }), {
    ...result, reused: true, earningsRetry: result.earnings,
  });

  filingCount = 1;
  const partial = { status: "checkpoint-ready", checkpoint: checkpoints[1], earnings: { expected: 2, captured: 1, pending: 1 } };
  assert.deepEqual(await collectOutcomeCheckpoint(directory, cohort, identity, { sources: collectors }), { ...partial, reused: false });
  assert.deepEqual(await collectOutcomeCheckpoint(directory, cohort, identity, { sources: collectors }), {
    ...partial, reused: true, earningsRetry: partial.earnings,
  });

  filingCount = 2;
  archiveFails = true;
  assert.deepEqual(await collectOutcomeCheckpoint(directory, cohort, identity, { sources: collectors }), {
    ...partial, reused: true, earningsRetry: { error: "Archive temporarily unavailable" },
  });
  archiveFails = false;
  const complete = { status: "checkpoint-ready", checkpoint: checkpoints[2], earnings: { expected: 2, captured: 2, pending: 0 } };
  assert.deepEqual(await collectOutcomeCheckpoint(directory, cohort, identity, { sources: collectors }), { ...complete, reused: false });
  assert.deepEqual(await collectOutcomeCheckpoint(directory, cohort, identity, { sources: collectors }), { ...complete, reused: true });
  assert.deepEqual(hits, ["market", "market", "earnings", "archive", "earnings", "earnings", "archive", "earnings",
    "earnings", "archive", "earnings", "archive"]);
});

test("an archived partial market capture can resume in a fresh collection directory", { skip: privateFixtureAvailable ? false : "Requires the private research packet" }, async (t) => {
  const cohort = "december-2021";
  const scope = outcomeScope(cohort, false);
  const root = mkdtempSync(join(tmpdir(), "amber-company-resume-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, value] of Object.entries({
    AMBER_RESEARCH_ARCHIVE_CACHE: join(root, "cache"),
    AMBER_RESEARCH_ARCHIVE_MODE: "offline",
  })) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  const clock = t.mock.timers;
  clock.enable({ apis: ["Date"], now: new Date(scope.closeAt) });
  const captures = join(root, "captures");
  await assert.rejects(resumeMarketCheckpoint(cohort, "a".repeat(64), captures), /close has not passed/);
  assert.ok(!existsSync(captures));

  clock.setTime(Date.parse(scope.closeAt) + 1000);
  const csv = Buffer.from("Date,SP500\n2026-12-31,100\n");
  const csvSha = await cacheHostedSource(csv);
  const funds = Buffer.from(JSON.stringify({
    ...scope.identity, reportDate: scope.outcome.reportDate, sources: { "sp500.csv": { sha256: csvSha } },
  }));
  const fundsSha = await cacheHostedSource(funds);
  const receipt = { version: 1, kind: "company-outcome-market", cohort, rehearsal: false,
    identity: scope.identity, createdAtUtc: new Date().toISOString(),
    files: [{ name: "fund-sources.json", sha256: fundsSha, bytes: funds.length, parts: [{ sha256: fundsSha, bytes: funds.length }] },
      { name: "sp500.csv", sha256: csvSha, bytes: csv.length, parts: [{ sha256: csvSha, bytes: csv.length }] }] };
  const digest = await cacheHostedSource(Buffer.from(JSON.stringify(receipt)));
  const corrupt = await cacheHostedSource(Buffer.from(JSON.stringify({
    ...receipt, files: [...receipt.files.slice(0, 1), { ...receipt.files[1], sha256: "0".repeat(64) }],
  })));
  await assert.rejects(resumeMarketCheckpoint("december-2023", digest, captures), /belongs to another cohort/);
  await assert.rejects(resumeMarketCheckpoint(cohort, corrupt, captures), /AssertionError/);
  assert.deepEqual(readdirSync(captures), []);

  await resumeMarketCheckpoint(cohort, digest, captures);
  const folder = join(captures, cohort);
  assert.deepEqual(readdirSync(captures), [cohort]);
  assert.deepEqual(readFileSync(join(folder, "fund-sources.json")), funds);
  assert.deepEqual(readFileSync(join(folder, "sp500.csv")), csv);
  assert.ok(!existsSync(join(folder, "checkpoint.json")));

  const partialReference = join(folder, partialMarketCheckpointFile);
  assert.equal(readFileSync(partialReference, "utf8").trim(), digest);

  const authoritative = join(root, "authoritative");
  mkdirSync(authoritative);
  const ledger = Buffer.from(JSON.stringify({ reservations: {} }));
  writeFileSync(join(authoritative, "ledger.json"), ledger);
  const ledgerSha256 = await cacheHostedSource(ledger);
  const confirmationInputs = { "forecast.json": "a".repeat(64), "forward-decision-registration": "b".repeat(64) };
  const opening = openCompanyConfirmation(authoritative, cohort, confirmationInputs);
  const firstScore = "c".repeat(64);
  recordFirstCompanyConfirmationScore(authoritative, cohort, opening, firstScore);
  const packed = makeCompanyReviewHandoff(authoritative, captures);
  const packedSha = await cacheHostedSource(packed);
  const newRun = join(root, "fresh-run");
  await assert.rejects(restoreCompanyReviewHandoff(packedSha, "0".repeat(64), newRun), /different ledger/);
  assert.ok(!existsSync(newRun));
  const restored = await restoreCompanyReviewHandoff(packedSha, ledgerSha256, newRun);
  assert.deepEqual(readFileSync(join(restored.authoritative, "ledger.json")), ledger);
  assert.deepEqual(companyConfirmationOpening(restored.authoritative, cohort), companyConfirmationOpening(authoritative, cohort));
  assert.equal(firstCompanyConfirmationScore(restored.authoritative, cohort, opening), firstScore);
  assert.deepEqual(readFileSync(join(restored.captures, cohort, "sp500.csv")), csv);
  assert.deepEqual(makeCompanyReviewHandoff(restored.authoritative, restored.captures), packed);
  await assert.rejects(restoreCompanyReviewHandoff(packedSha, ledgerSha256, newRun), { code: "EEXIST" });

  const readyReference = { identity: scope.identity, checkpoint: digest, earnings: { expected: 1, captured: 1, pending: 0 } };
  writeFileSync(join(folder, "checkpoint.json"), JSON.stringify(readyReference));
  const readyPack = await cacheHostedSource(makeCompanyReviewHandoff(authoritative, captures));
  const complete = await restoreCompanyReviewHandoff(readyPack, ledgerSha256, join(root, "ready-run"));
  assert.deepEqual(await collectOutcomeCheckpoint(complete.captures, cohort, scope.identity), {
    status: "checkpoint-ready", checkpoint: digest, earnings: readyReference.earnings, reused: true,
  });
  rmSync(join(folder, "checkpoint.json"));

  let ready = false;
  let archivalCount = 0;
  const updated = "b".repeat(64);
  const sources = {
    async market(_name: string, directory: string) {
      assert.equal(directory, folder);
      assert.deepEqual(readFileSync(join(directory, "sp500.csv")), csv);
      return { funds: { ready, pending: ready ? [] : Object.keys(scope.outcome.funds) },
        market: { corporateActionHeadlinesPendingThrough: null } };
    },
    async earnings() {
      assert.ok(ready);
      return { expected: 1, captured: 1, pending: {} };
    },
    async archive(_name: string, _directory: string, prior?: MarketCheckpointRevision) {
      assert.deepEqual(prior, { kind: "market", digest });
      archivalCount++;
      return { identity: scope.identity, manifestSha256: ready ? updated : digest };
    },
  };
  const inputs = { sources, archivePending: true };
  const result = await collectOutcomeCheckpoint(captures, cohort, scope.identity, inputs);
  assert.equal(result.status, "waiting-for-public-sources");
  if (result.status === "waiting-for-public-sources" && "partialCheckpoint" in result) {
    assert.equal(result.partialCheckpoint, digest);
  } else {
    assert.fail("Expected a resumable partial checkpoint.");
  }
  assert.equal(archivalCount, 1);
  assert.ok(!existsSync(join(folder, "checkpoint.json")));
  assert.equal(readFileSync(partialReference, "utf8").trim(), digest);
  ready = true;
  const qualified = await collectOutcomeCheckpoint(captures, cohort, scope.identity, inputs);
  assert.equal(qualified.status, "checkpoint-ready");
  assert.equal(archivalCount, 2);
  assert.deepEqual(JSON.parse(readFileSync(join(folder, "checkpoint.json"), "utf8")).checkpoint, updated);
  await assert.rejects(resumeMarketCheckpoint(cohort, digest, captures), /Capture already exists/);
});
