import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "pg";
import { publicCashConversionPin, cashConversionRegistration } from "../scripts/valuation-research-cash-conversion.ts";
import { encode, sha256 } from "../scripts/valuation-research-engine-archive.ts";
import { prospectiveQuarter, readProspectiveCalendar } from "../scripts/valuation-research-prospective-clock.ts";
import { scorePublicCheckpointReplay } from "../scripts/valuation-research-public-checkpoint-replay.ts";
import { restoreHostedPublicCheckpoints } from "../scripts/valuation-research-public-checkpoint-store.ts";
import { collectHostedPublicSec } from "../scripts/valuation-research-hosted-public-sec.ts";
import { publicShadowPortfolios } from "../scripts/valuation-research-public-portfolio-controls.ts";
import { profitabilityRegistration, publicProfitabilityFormation, publicProfitabilityPolicy } from "../scripts/valuation-research-public-profitability.ts";
import { mergePublicEntryAttempts } from "../scripts/valuation-research-public-shadow-entry-merge.ts";
import { loadFormation } from "../scripts/valuation-research-public-shadow-review.ts";

const testUrl = process.env.AMBER_TEST_POSTGRES_URL;
test("hosted SEC worker replays and publishes verified broad-cohort evidence", { skip: !testUrl }, async (t) => {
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
    for (const file of ["0023_valuation_research_source_objects.sql", "0033_valuation_research_public_checkpoints.sql"]) await db.query(readFileSync(`drizzle/${file}`, "utf8"));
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
  const rows = [{ securityId: "NYSE:TEST:1", issuerId: "0000001234", ticker: "TEST", size: "mid",
    quote: { status: "fresh" }, latestPeriodEnd: "2026-09-30", fundamentalAnchor: { fiscalPeriod: "Q3", periodEnd: "2026-09-30", shares: 10, revenue: 100 },
    cashConversionBasis: { status: "formation-operating-income-unavailable" },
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
  const issuer = "0000001234", prefix = `CIK${issuer}`;
  const original = "0000001234-27-000003", annual = "0000001234-27-000001";
  const columns = (ids: string[], types: string[], periods: string[], filed: string[]) => ({
    accessionNumber: ids, form: types, reportDate: periods, filingDate: filed,
    acceptanceDateTime: filed.map((date) => `${date}T15:00:00Z`), primaryDocument: ids.map((id) => id + ".htm"),
  });
  const submissions = Buffer.from(JSON.stringify({ cik: Number(issuer), filings: {
    recent: columns([original], ["10-Q"], ["2027-09-30"], ["2027-10-30"]),
    files: [{ name: prefix + "-submissions-001.json", filingFrom: "2026-08-01", filingTo: "2027-02-20" }],
  } }));
  const history = Buffer.from(JSON.stringify(columns([annual], ["10-K"], ["2026-12-31"], ["2027-02-10"])));
  const facts = Buffer.from(JSON.stringify({ cik: Number(issuer), facts: { "us-gaap": { Revenues: { units: { USD: [
    { accn: annual, start: "2026-01-01", end: "2026-12-31", val: 120e6 },
    { accn: original, start: "2027-01-01", end: "2027-09-30", val: 110e6 },
    { accn: original, start: "2026-01-01", end: "2026-09-30", val: 95e6 },
  ] } } } } }));
  const sourceFiles = new Map([[`/submissions/${prefix}.json`, submissions],
    [`/submissions/${prefix}-submissions-001.json`, history], [`/api/xbrl/companyfacts/${prefix}.json`, facts]]);
  let checks = 0;
  const args = { quarter: "2026q4", archive, entrySha256: entryHash, horizon: 1 as const, schedule, observedAt: now,
    issuerIds: [issuer], verifyCurrentCapture: async () => { checks++; }, download: async (path: string) => { const bytes = sourceFiles.get(path); assert.ok(bytes); return bytes; } };
  await assert.rejects(collectHostedPublicSec({ ...args, issuerIds: Array.from({ length: 25 }, (_, index) =>
    String(index).padStart(10, "0")) }), /1–24 distinct/);
  let rejectedDownloads = 0;
  await assert.rejects(collectHostedPublicSec({ ...args, observedAt: Date.parse("2027-01-01T00:00:00Z"),
    download: async () => { rejectedDownloads++; throw new Error("unexpected download"); } }), /not matured/);
  assert.equal(rejectedDownloads, 0);
  checks = 0;
  await assert.rejects(collectHostedPublicSec({ ...args, verifyCurrentCapture: async () => { throw new Error("capture advanced"); },
    download: async () => { rejectedDownloads++; throw new Error("unexpected download"); } }), /capture advanced/);
  assert.equal(rejectedDownloads, 0);
  const result = await collectHostedPublicSec(args);
  assert.equal(result.status, "checkpoint-appended");
  assert.equal(checks, 2);
  assert.equal(result.securitiesRequested, 1);
  assert.equal(result.securitiesAdded, 1);
  if (result.status !== "checkpoint-appended") throw new Error("Expected synthetic checkpoint.");
  const restored = join(root, "restored");
  const replay = await restoreHostedPublicCheckpoints("2026q4", restored, entryHash, 1, formation, schedule, scorePublicCheckpointReplay);
  assert.equal(replay.status, "restored");
  assert.equal(replay.evidenceSha256, result.evidenceSha256);
  const receipt = JSON.parse(readFileSync(join(restored, "checkpoints", entryHash, "1", "after-root.json"), "utf8"));
  assert.equal(receipt.result.rows[0].actual.reported.revenue, 135);
  assert.equal(receipt.result.rows[0].actual.reported.target.accession, original);
  for (const source of result.sources) assert.equal(sha256(readFileSync(source.path)), source.sha256);
  assert.equal(sha256(result.observation), result.sourceObservation);
  const next = await collectHostedPublicSec({ ...args, download: async () => { throw new Error("private-secret-token"); } });
  assert.equal(next.status, "source-unavailable");
  if (next.status === "source-unavailable") assert.ok(!next.observation.toString().includes("private-secret-token"));
});
