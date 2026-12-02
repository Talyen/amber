import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "pg";
import { publicCashConversionPin, cashConversionRegistration } from "../scripts/valuation-research-cash-conversion.ts";
import { encode, sha256 } from "../scripts/valuation-research-engine-archive.ts";
import { publicHoldingCohortPath } from "../scripts/valuation-research-holding-collection.ts";
import { runHostedPublicQuarterlyReview } from "../scripts/valuation-research-hosted-public-review.ts";
import { prospectiveQuarter, readProspectiveCalendar } from "../scripts/valuation-research-prospective-clock.ts";
import { scorePublicCheckpointReplay } from "../scripts/valuation-research-public-checkpoint-replay.ts";
import { saveHostedPublicCheckpoint } from "../scripts/valuation-research-public-checkpoint-store.ts";
import { publicShadowPortfolios } from "../scripts/valuation-research-public-portfolio-controls.ts";
import { profitabilityRegistration, publicProfitabilityFormation, publicProfitabilityPolicy } from "../scripts/valuation-research-public-profitability.ts";
import { loadHostedQuarterlyReviewChain } from "../scripts/valuation-research-public-review-store.ts";
import { mergePublicEntryAttempts } from "../scripts/valuation-research-public-shadow-entry-merge.ts";
import { loadFormation } from "../scripts/valuation-research-public-shadow-review.ts";

const testUrl = process.env.AMBER_TEST_POSTGRES_URL;
test("two replayed hosted checkpoint revisions append a fresh quarterly report", { skip: !testUrl }, async (t) => {
  const parsed = new URL(testUrl!);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname));
  const admin = new Client({ connectionString: testUrl });
  await admin.connect();
  const name = `amber_review_replay_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`create database ${name}`);
  parsed.pathname = `/${name}`;
  const old = process.env.DATABASE_URL;
  process.env.DATABASE_URL = parsed.href;
  t.after(async () => {
    if (old === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = old;
    try { await admin.query(`drop database ${name}`); } finally { await admin.end(); }
  });
  const db = new Client({ connectionString: parsed.href });
  await db.connect();
  try {
    for (const file of ["0023_valuation_research_source_objects.sql", "0033_valuation_research_public_checkpoints.sql",
      "0034_valuation_research_public_reviews.sql"]) await db.query(readFileSync(`drizzle/${file}`, "utf8"));
  } finally { await db.end(); }
  const now = Date.parse("2030-01-15T15:00:00Z");
  t.mock.method(Date, "now", () => now);
  const root = mkdtempSync(join(tmpdir(), "amber-hosted-review-replay-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const archive = join(root, "captured");
  const calendarSource = JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8"));
  calendarSource.through = "2030-01-31";
  const calendarBytes = Buffer.from(encode(calendarSource));
  const calendar = readProspectiveCalendar(calendarSource);
  const schedule = { calendar, calendarBytes, calendarSha256: sha256(calendarBytes) };
  const q = prospectiveQuarter(calendar, "2026q4");
  const registrationSha256 = sha256(readFileSync("research/valuation/prospective-public-shadow-registration-2026q4.json"));
  const policy = publicProfitabilityPolicy(q.decision)!;
  const pins = { [profitabilityRegistration]: policy.sha256, [cashConversionRegistration]: publicCashConversionPin(q.decision)! };
  const freeze = { entry: q.entry, frozenAt: "2027-01-01T01:00:00.000Z", shadowRegistrationSha256: registrationSha256,
    receiptSha256: pins, engineSha256: { checkout: "1".repeat(64), incumbent: "2".repeat(64), legacy: "3".repeat(64) } };
  const reference = { fairValue: 50, fairValueUpsidePct: 5, irrPct: 8, shareholderIrrPct: 6, rankShareholderIrrPct: 6,
    route: "operating", lens: "fcf", withholding: null, assumptions: { growth: 2 }, annualForecasts: [],
    publishedReturnBasis: "operating enterprise IRR", publishedReturnField: "irrPct" };
  const rows = [{ securityId: "NYSE:TEST:1", issuerId: "0000000001", ticker: "TEST", size: "mid",
    quote: { status: "fresh" }, latestPeriodEnd: "2026-09-30", fundamentalAnchor: null,
    controls: { returnPct: 5 }, profitabilityBasis: { status: "missing-profitability-facts" },
    legacy: reference, incumbent: reference, checkout: { ...reference, fairValue: 47 } }];
  const groups = ["combined", "large", "mid", "small"];
  const pairs = Object.fromEntries(groups.map((group) => [group, { irr: { intended: [] }, cashYield: { intended: [] } }]));
  const profitabilityFormation = publicProfitabilityFormation(rows as never, q.decision, policy.minimum);
  const portfolios = { ...publicShadowPortfolios(pairs as never, groups), ...profitabilityFormation.portfolios };
  const ledger = Buffer.from(encode({ freeze, rows, pairedRankingsByGroup: pairs, profitabilityFormation }));
  const decisionHash = sha256(ledger);
  const forecast = join(archive, "decision", "steps", "forecast");
  mkdirSync(forecast, { recursive: true });
  writeFileSync(join(forecast, "decision-forecast-ledger.json"), ledger);
  writeFileSync(join(forecast, "decision-forecast-intake.json"), encode({ ...freeze, decision: q.decision, forecastLedgerSha256: decisionHash }));
  const attempt = { decision: q.decision, entry: q.entry, decisionLedgerSha256: decisionHash, entries: [], portfolios };
  const attemptBytes = Buffer.from(encode(attempt)), attemptSha = sha256(attemptBytes);
  const step = join(archive, "entry", "price-attempts", "first", "steps", "entries");
  mkdirSync(step, { recursive: true });
  writeFileSync(join(step, "entry-ledger.json"), attemptBytes);
  writeFileSync(join(step, "entry-intake.json"), encode({ mode: "registered-public-shadow-entry", decisionLedgerSha256: decisionHash,
    entryLedgerSha256: attemptSha, entryStates: {} }));
  const entryBytes = Buffer.from(encode(mergePublicEntryAttempts([{ sha256: attemptSha, evidence: attempt }])));
  const entryHash = sha256(entryBytes);
  const entryPath = join(archive, "entry", "reconciled");
  mkdirSync(entryPath, { recursive: true });
  writeFileSync(join(entryPath, `${entryHash}.json`), entryBytes);
  const formation = loadFormation(archive, entryHash, calendar, entryBytes);
  const captureHash = "d".repeat(64);
  const operations = { schedule,
    head: async (quarter: string) => quarter === "2026q4" ?
      { sequence: 1, kind: "entry" as const, parentSha256: "c".repeat(64), sha256: captureHash } : null,
    restore: async (destination: string, quarter: string) => {
      const path = publicHoldingCohortPath(destination, quarter);
      cpSync(archive, path, { recursive: true });
      return { status: "restored" as const, quarter, path, sha256: captureHash };
    },
  };
  const initial = await runHostedPublicQuarterlyReview(false, now, operations);
  assert.equal(initial.status, "quarterly-review-archived");
  assert.ok(initial.quarter);
  const original = (await loadHostedQuarterlyReviewChain(initial.quarter))[0];
  assert.equal(JSON.parse(original.bytes.toString()).archiveIssues.length, 0);
  // Backfill older due quarters before expecting the current review to revise.
  let current = false;
  for (let pass = 0; pass < 16; pass++) {
    const result = await runHostedPublicQuarterlyReview(false, now, operations);
    if (result.status === "quarterly-review-current") { current = true; break; }
    assert.equal(result.status, "quarterly-review-archived");
  }
  assert.ok(current, "Quarterly backlog should settle before the revision.");
  const objects = join(archive, "checkpoints", "objects"), checkpointDir = join(archive, "checkpoints", entryHash, "3");
  mkdirSync(objects, { recursive: true });
  mkdirSync(checkpointDir, { recursive: true });
  const retainRaw = (bytes: Buffer) => { const hash = sha256(bytes); writeFileSync(join(objects, hash), bytes); return hash; };
  retainRaw(calendarBytes);
  const evidence = { schemaVersion: 1 as const, quarter: formation.quarter.id, horizon: 3 as const,
    observedAt: "2030-01-05T21:00:00.000Z", decisionManifestSha256: decisionHash, entrySha256: entryHash,
    sources: {}, benchmarks: [], rows: [] };
  const saveRevision = async (payload: typeof evidence & { supersedes?: { sha256: string; reason: string } },
    prior?: { evidenceSha256: string }) => {
    const evidenceHash = retainRaw(Buffer.from(encode(payload)));
    const result = scorePublicCheckpointReplay({ ...formation, calendar, evidence: payload, directory: root, now,
      retainRaw, findRetainedRaw: (hash) => readFileSync(join(objects, hash)), ...(prior ? { prior: prior as never } : {}) });
    const receipt = { schemaVersion: 1, quarter: formation.quarter.id, decisionManifestSha256: decisionHash, entrySha256: entryHash,
      evidenceSha256: evidenceHash, recordedAt: new Date(now).toISOString(), calendarSha256: schedule.calendarSha256,
      scorerSha256: sha256("canonical synthetic scorer"), runtime: process.version,
      ...(payload.supersedes ? { supersedes: payload.supersedes } : {}), result };
    writeFileSync(join(checkpointDir, `after-${payload.supersedes?.sha256 ?? "root"}.json`), encode(receipt));
    await saveHostedPublicCheckpoint("2026q4", archive, entryHash, 3, formation, schedule, evidenceHash, scorePublicCheckpointReplay);
    return receipt;
  };
  const first = await saveRevision(evidence);
  const second = await saveRevision({ ...evidence, observedAt: "2030-01-06T21:00:00.000Z",
    supersedes: { sha256: first.evidenceSha256, reason: "Synthetic later evidence" } }, first);
  // A self-consistently hashed row still must replay to its source evidence.
  const tampered = structuredClone(second);
  tampered.result.roster++;
  const altered = Buffer.from(encode(tampered));
  const originalReceipt = Buffer.from(encode(second));
  const corrupt = new Client({ connectionString: parsed.href });
  await corrupt.connect();
  try {
    await corrupt.query(`update valuation_research_public_checkpoints set payload = $1, payload_sha256 = $2
      where quarter = $3 and evidence_sha256 = $4`, [altered, sha256(altered), "2026q4", second.evidenceSha256]);
    await assert.rejects(runHostedPublicQuarterlyReview(false, now + 60_000, operations), /does not replay/);
    assert.equal((await loadHostedQuarterlyReviewChain(initial.quarter)).length, 1);
    await corrupt.query(`update valuation_research_public_checkpoints set payload = $1, payload_sha256 = $2
      where quarter = $3 and evidence_sha256 = $4`, [originalReceipt, sha256(originalReceipt), "2026q4", second.evidenceSha256]);
  } finally { await corrupt.end(); }
  const revised = await runHostedPublicQuarterlyReview(false, now + 60_000, operations);
  assert.equal(revised.status, "quarterly-review-revised");
  const reviews = await loadHostedQuarterlyReviewChain(initial.quarter);
  assert.equal(reviews.length, 2);
  const report = JSON.parse(reviews[1].bytes.toString());
  assert.equal(report.supersedes, original.sha256);
  assert.equal(report.archiveIssues.length, 0);
  assert.equal(report.cohortStatus.find((cohort: { quarter: string }) => cohort.quarter === "public-shadow-2026q4")
    .horizons.find((horizon: { horizon: number }) => horizon.horizon === 3).receipt, second.evidenceSha256);
});
