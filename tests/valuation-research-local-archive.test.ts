import { existsSync } from "node:fs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openCompanyConfirmation, companyConfirmationOpening } from "../scripts/valuation-research-company-confirmation.ts";
import { outcomeScope } from "../scripts/valuation-research-company-outcome-cohorts.ts";
import { partialMarketCheckpointFile, saveMarketCheckpoint } from "../scripts/valuation-research-company-market-checkpoint.ts";
import { makeCompanyReviewHandoff, restoreCompanyReviewHandoff } from "../scripts/valuation-research-company-review-handoff.ts";
import { loadCompanyScore, saveCompanyScore } from "../scripts/valuation-research-company-score-archive.ts";
import { sha256 } from "../scripts/valuation-research-engine-archive.ts";
import { loadHostedSource, saveHostedSource } from "../scripts/valuation-research-hosted-source.ts";
const privateFixtureAvailable = existsSync(new URL("../research/valuation/fair-value-broad-december-2021-registration.json", import.meta.url));

const encode = (value: unknown) => Buffer.from(JSON.stringify(value) + "\n");

test("local archive retains a company checkpoint, score and handoff without database access", { skip: privateFixtureAvailable ? false : "Requires the private research packet" }, async t => {
  const root = mkdtempSync(join(tmpdir(), "amber-local-archive-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const variables = {
    AMBER_RESEARCH_ARCHIVE_CACHE: join(root, "archive"),
    AMBER_RESEARCH_ARCHIVE_MODE: "local",
    DATABASE_URL: "invalid-connection-string",
  };
  for (const [name, value] of Object.entries(variables)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  const cohort = "december-2021";
  const { identity, outcome, closeAt } = outcomeScope(cohort, false);
  t.mock.timers.enable({ apis: ["Date"], now: new Date(Date.parse(closeAt) + 1000) });
  const captures = join(root, "captures");
  const capture = join(captures, cohort);
  const authoritative = join(root, "authoritative");
  mkdirSync(capture, { recursive: true });
  mkdirSync(authoritative);
  const csv = Buffer.from("Date,SP500\n2026-12-31,100\n");
  writeFileSync(join(capture, "sp500.csv"), csv);
  writeFileSync(join(capture, "fund-sources.json"), encode({
    ...identity, reportDate: outcome.reportDate, sources: { "sp500.csv": { sha256: sha256(csv) } },
  }));
  const checkpoint = await saveMarketCheckpoint(cohort, false, capture);
  writeFileSync(join(capture, partialMarketCheckpointFile), checkpoint.manifestSha256 + "\n");

  const ledger = encode({ reservations: {} });
  const history = encode({ reservations: {} });
  const decisionRegistration = encode({ candidate: "equalBlendCappedAt40Pct" });
  writeFileSync(join(authoritative, "ledger.json"), ledger);
  const forecastSha256 = "a".repeat(64);
  const openingSha256 = openCompanyConfirmation(authoritative, cohort, {
    "forecast.json": forecastSha256, "forward-decision-registration": sha256(decisionRegistration),
  });
  const confirmationOpening = companyConfirmationOpening(authoritative, cohort);
  const score = encode({ ...identity, forecastSha256, scope: "frozen prospective outcome comparison",
    confirmationOpeningSha256: openingSha256 });
  const saved = await saveCompanyScore({ cohort, rehearsal: false, marketCheckpointSha256: checkpoint.manifestSha256 },
    { score, ledger, history, decisionRegistration, confirmationOpening });
  assert.deepEqual((await loadCompanyScore(saved.receiptSha256)).score, score);

  const handoff = makeCompanyReviewHandoff(authoritative, captures);
  const handoffSha256 = await saveHostedSource(handoff);
  assert.equal(handoffSha256, sha256(handoff));
  const restored = await restoreCompanyReviewHandoff(handoffSha256, sha256(ledger), join(root, "restored"));
  assert.deepEqual(readFileSync(join(restored.captures, cohort, "sp500.csv")), csv);
  assert.deepEqual(readFileSync(join(restored.authoritative, "ledger.json")), ledger);
  assert.deepEqual(companyConfirmationOpening(restored.authoritative, cohort), confirmationOpening);

  await assert.rejects(loadHostedSource("f".repeat(64)), /Missing or invalid cached research object/);
  process.env.AMBER_RESEARCH_ARCHIVE_MODE = "offline";
  assert.deepEqual(await loadHostedSource(handoffSha256), handoff);
  await assert.rejects(saveHostedSource(Buffer.from("new object")), /offline mode/);
  process.env.AMBER_RESEARCH_ARCHIVE_MODE = "local";
  delete process.env.AMBER_RESEARCH_ARCHIVE_CACHE;
  await assert.rejects(saveHostedSource(Buffer.from("new object")), /requires AMBER_RESEARCH_ARCHIVE_CACHE/);
});
