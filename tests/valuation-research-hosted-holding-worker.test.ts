import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { prospectiveQuarter, readProspectiveCalendar } from "../scripts/valuation-research-prospective-clock.ts";
import { prepareHostedHoldingMonth } from "../scripts/valuation-research-hosted-holding-worker.ts";
import { syncMarketBackups } from "../scripts/valuation-research-market-backup.ts";
import type { HostedMarketBackupKind, HostedMarketBackupMetadata } from "../scripts/valuation-research-monthly-backup-store.ts";
import type { HoldingSourceRoster } from "../scripts/valuation-research-public-holding-sources.ts";

const calendar = readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8")));
const quarter = prospectiveQuarter(calendar, "2026q4");
const securityId = "ISIN:US0000000001";
const roster: HoldingSourceRoster = { scope: { quarter: quarter.id, decision: quarter.decision, entry: quarter.entry },
  selected: [{ securityId, issuerId: "0000000123", ticker: "FIX", exchange: "NYSE", size: "large", classId: "US0000000001" }],
  portfolios: { sample: { intended: [{ securityId, weight: 1 }] } }, decisionSha256: "a".repeat(64), entrySha256: "b".repeat(64),
  entryAttemptSha256: ["c".repeat(64)], portfolioSecurities: 1 };

test("hosted month replays every prior receipt, shares raw sources, and withholds conflicting revisions", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2027-02-03T17:00:00Z"));
  const temp = mkdtempSync(join(tmpdir(), "amber-hosted-holding-worker-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const revisions: (HostedMarketBackupMetadata & { month: string; bytes: Buffer })[] = [];
  const list = async (_kind: HostedMarketBackupKind, month?: string) => revisions.filter((row) => !month || row.month === month);
  const load = async (_kind: HostedMarketBackupKind, month: string, selection: string) => {
    const row = revisions.find((item) => item.month === month && item.selectionSha256 === selection);
    return row ? { bytes: row.bytes, sha256: row.sha256 } : null;
  };
  let fetches = 0;
  let variant = "first";
  const fetchSource = async (source: "chart" | "dividends") => {
    fetches++;
    return Buffer.from(JSON.stringify(source === "chart" ? { chart: { result: [{ meta: { symbol: "FIX", exchangeName: "NYQ",
      currency: "USD", instrumentType: "EQUITY", exchangeTimezoneName: "America/New_York", variant }, timestamp: [],
      indicators: { quote: [{}] } }], error: null } } : { status: { rCode: 200 }, data: { dividends: { rows: [] } } }));
  };
  const options = { list, load, publicInput: async (root: string, id: string) =>
    ({ status: "restored" as const, quarter: id, path: root, sha256: "d".repeat(64) }),
    productEntries: async () => [quarter.id], roster: async () => roster, fetchSource };
  const first = await prepareHostedHoldingMonth(join(temp, "first"), join(temp, "first-backups"), quarter.id, "2027-01", options);
  assert.deepEqual(first.results.map((item) => item.status), ["collected", "collected"]);
  assert.equal(fetches, 2);
  assert.equal(first.staged.length, 1);
  function addRevision(staged: typeof first.staged[number]) {
    const bytes = readFileSync(staged.file);
    const selectionSha256 = JSON.parse(gunzipSync(bytes).toString("utf8")).selectionSha256;
    revisions.push({ month: staged.month, selectionSha256, sha256: staged.sha256, benchmark: false,
      holdingReceipts: staged.holdingReceipts, recordedAt: "2027-02-03T17:00:00Z", bytes });
  }
  addRevision(first.staged[0]);
  const second = await prepareHostedHoldingMonth(join(temp, "second"), join(temp, "second-backups"), quarter.id, "2027-01", options);
  assert.deepEqual(second.results.map((item) => item.status), ["already-captured", "already-captured"]);
  assert.equal(fetches, 2);
  assert.deepEqual(second.staged, []);

  variant = "different original source";
  const competing = await prepareHostedHoldingMonth(join(temp, "competing"), join(temp, "competing-backups"), quarter.id, "2027-01",
    { ...options, list: async () => [] });
  addRevision(competing.staged[0]);
  const beforeConflict = fetches;
  await assert.rejects(prepareHostedHoldingMonth(join(temp, "conflict"), join(temp, "conflict-backups"), quarter.id, "2027-01", options),
    /Conflicting archived market evidence/);
  assert.equal(fetches, beforeConflict);
});

test("hosted month replays pinned partial attempts before retrying on a later day", async (t) => {
  let now = Date.parse("2027-02-03T17:00:00Z");
  t.mock.method(Date, "now", () => now);
  const temp = mkdtempSync(join(tmpdir(), "amber-hosted-holding-retry-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const revisions: (HostedMarketBackupMetadata & { month: string; bytes: Buffer })[] = [];
  const list = async (_kind: HostedMarketBackupKind, month?: string) => revisions.filter((row) => !month || row.month === month);
  const load = async (_kind: HostedMarketBackupKind, month: string, selection: string) => {
    const row = revisions.find((item) => item.month === month && item.selectionSha256 === selection);
    return row ? { bytes: row.bytes, sha256: row.sha256 } : null;
  };
  const fetchSource = async (source: "chart" | "dividends") =>
    Buffer.from(JSON.stringify(source === "chart" ? { chart: { result: [{ meta: { symbol: "FIX", exchangeName: "NYQ",
      currency: "USD", instrumentType: "EQUITY", exchangeTimezoneName: "America/New_York" }, timestamp: [],
      indicators: { quote: [{}] } }], error: null } } : { status: { rCode: 200 }, data: { dividends: {
        rows: now < Date.parse("2027-02-04T00:00:00Z") ? null : [],
      } } }));
  const options = { list, load, publicInput: async (root: string, id: string) =>
    ({ status: "restored" as const, quarter: id, path: root, sha256: "d".repeat(64) }),
    productEntries: async () => [quarter.id], roster: async () => roster, fetchSource };
  const first = await prepareHostedHoldingMonth(join(temp, "first"), join(temp, "out-first"), quarter.id, "2027-01", options);
  assert.ok(first.results.every((item) => item.status === "collected" && item.receipt.status === "missing-source-responses"));
  const item = first.staged[0], bytes = readFileSync(item.file);
  revisions.push({ month: item.month, selectionSha256: JSON.parse(gunzipSync(bytes).toString("utf8")).selectionSha256,
    sha256: item.sha256, benchmark: false, holdingReceipts: item.holdingReceipts, recordedAt: "2027-02-03T17:00:00Z", bytes });
  const sameDay = await prepareHostedHoldingMonth(join(temp, "same"), join(temp, "out-same"), quarter.id, "2027-01", options);
  assert.deepEqual(sameDay.results.map((result) => result.status), ["already-attempted-today", "already-attempted-today"]);
  now = Date.parse("2027-02-04T17:00:00Z");
  const retried = await prepareHostedHoldingMonth(join(temp, "retry"), join(temp, "out-retry"), quarter.id, "2027-01", options);
  assert.ok(retried.results.every((result) => result.status === "collected" && result.receipt.status === "captured"));
  assert.equal(retried.staged[0].holdingReceipts, 4);
});

test("a previously captured null dividend table can be retried without changing its original archive", async (t) => {
  let now = Date.parse("2027-02-03T17:00:00Z");
  t.mock.method(Date, "now", () => now);
  const temp = mkdtempSync(join(tmpdir(), "amber-hosted-null-dividend-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const revisions: (HostedMarketBackupMetadata & { month: string; bytes: Buffer })[] = [];
  const list = async (_kind: HostedMarketBackupKind, month?: string) => revisions.filter((row) => !month || row.month === month);
  const load = async (_kind: HostedMarketBackupKind, month: string, selection: string) => {
    const row = revisions.find((item) => item.month === month && item.selectionSha256 === selection);
    return row ? { bytes: row.bytes, sha256: row.sha256 } : null;
  };
  const options = { list, load, publicInput: async (root: string, id: string) =>
    ({ status: "restored" as const, quarter: id, path: root, sha256: "d".repeat(64) }),
    productEntries: async () => [], roster: async () => roster,
    fetchSource: async (source: "chart" | "dividends") => Buffer.from(JSON.stringify(source === "chart" ?
      { chart: { result: [{ meta: { symbol: "FIX", exchangeName: "NYQ", currency: "USD", instrumentType: "EQUITY",
        exchangeTimezoneName: "America/New_York" }, timestamp: [], indicators: { quote: [{}] } }], error: null } } :
      { status: { rCode: 200 }, data: { dividends: { rows: now < Date.parse("2027-02-04T00:00:00Z") ? null : [] } } })) };
  const root = join(temp, "original");
  const first = await prepareHostedHoldingMonth(root, join(temp, "out-first"), quarter.id, "2027-01", options);
  assert.ok(first.results[0].status === "collected" && first.results[0].receipt.status === "missing-source-responses");
  // Recreate a receipt written by the previous version, which treated the null as captured.
  const receiptPath = join(root, "prospective-market-holding-monthly", "reports", quarter.id, "2027-01", "2027-02-03.json");
  const legacy = JSON.parse(readFileSync(receiptPath, "utf8"));
  const forged = { ...legacy, nullDividendResponses: 0, status: "captured" };
  writeFileSync(receiptPath, JSON.stringify(forged, null, 2) + "\n");
  mkdirSync(join(temp, "forged-backups"));
  assert.throws(() => syncMarketBackups(root, join(temp, "forged-backups")), /1 !== 0/);
  delete legacy.nullDividendResponses;
  legacy.status = "captured";
  writeFileSync(receiptPath, JSON.stringify(legacy, null, 2) + "\n");
  function addRevision(staged: typeof first.staged[number]) {
    const bytes = readFileSync(staged.file);
    revisions.push({ month: staged.month, selectionSha256: JSON.parse(gunzipSync(bytes).toString("utf8")).selectionSha256,
      sha256: staged.sha256, benchmark: false, holdingReceipts: staged.holdingReceipts, recordedAt: new Date(now).toISOString(), bytes });
  }
  mkdirSync(join(temp, "legacy-backups"));
  addRevision(syncMarketBackups(root, join(temp, "legacy-backups")).staged[0]);
  now = Date.parse("2027-02-04T17:00:00Z");
  const recovered = await prepareHostedHoldingMonth(join(temp, "recovered"), join(temp, "recovered-backups"), quarter.id, "2027-01", options);
  assert.ok(recovered.results[0].status === "collected" && recovered.results[0].receipt.status === "captured");
  const source = join(temp, "recovered", "prospective-market-holding-monthly", "sources", "2027-01-01_2027-01-31");
  assert.ok(readdirSync(source).some((name) => /^dividends-FIX\.R[a-f0-9]{64}\.json$/.test(name)));
  assert.ok(readdirSync(source).includes("dividends-FIX.json"));
  addRevision(recovered.staged[0]);
  const replayed = await prepareHostedHoldingMonth(join(temp, "replayed"), join(temp, "replayed-backups"), quarter.id, "2027-01", options);
  assert.equal(replayed.results[0].status, "already-captured");
});
