import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { Client } from "pg";
import { encode, sha256 } from "../scripts/valuation-research-engine-archive.ts";
import { syncMarketBackups } from "../scripts/valuation-research-market-backup.ts";
import { readProspectiveCalendar } from "../scripts/valuation-research-prospective-clock.ts";
import { listHostedHoldingAttempts, listHostedMarketBackups, loadHostedMarketBackup, saveHostedMarketBackup, withHostedMarketMonthLock,
  verifyHostedMarketBackupAccess } from "../scripts/valuation-research-monthly-backup-store.ts";
import { createTestDatabase, skipWithoutPostgres } from "./helpers/postgres.ts";
import { tempDir } from "./helpers/temp-dir.ts";

test("verified monthly backups retain revisions and drive hosted benchmark catch-up", { skip: skipWithoutPostgres }, async (t) => {
  const { url: parsed } = await createTestDatabase(t, { applyTwice: true,
    migrations: ["0028_valuation_research_monthly_backups.sql", "0030_valuation_research_holding_attempts.sql"] });
  let now = Date.parse("2026-12-03T12:00:00Z");
  t.mock.method(Date, "now", () => now);
  const root = tempDir(t, "amber-hosted-market-test-");
  const src = join(root, "input"), out = join(root, "out");
  const sources = "prospective-market-holding-monthly/sources/2026-11-02_2026-11-30";
  const reports = "prospective-market-holding-monthly/reports/2026q4/2026-11";
  for (const dir of [out, join(src, sources), join(src, reports)]) mkdirSync(dir, { recursive: true });
  const raw = Buffer.from("{}");
  const source = encode({ url: "https://example.com/chart", observedAt: "2026-12-01T10:00:00Z",
    sha256: sha256(raw), gzipBase64: gzipSync(raw).toString("base64") });
  writeFileSync(join(src, sources, "chart-AAA.json"), source);
  const report = encode({ rows: [{ ticker: "AAA", chartSha256: sha256(raw), dividendSha256: null }] });
  writeFileSync(join(src, reports, `report-${sha256(report)}.json`), report);
  const receipt = { schemaVersion: 1, mode: "collect", quarter: "2026q4", month: "2026-11", from: "2026-11-02",
    through: "2026-11-30", observedAt: "2026-12-01T11:00:00Z", reportSha256: sha256(report),
    status: "missing-source-responses", missingSourceResponses: 1,
    sourceReceiptsSha256: sha256(encode([["chart-AAA.json", sha256(source)]])) };
  writeFileSync(join(src, reports, "2026-12-01.json"), encode(receipt));
  const [first] = syncMarketBackups(src, out).staged;
  const bytes = readFileSync(first.file);
  await verifyHostedMarketBackupAccess();
  const results = await Promise.all([saveHostedMarketBackup("registered", "2026-11", bytes),
    saveHostedMarketBackup("registered", "2026-11", bytes)]);
  assert.deepEqual(results.map((r) => r.status).sort(), ["already-saved", "saved"]);
  assert.equal(results[0].holdingReceipts, 1);
  assert.equal(results[0].benchmark, false);
  assert.deepEqual((await loadHostedMarketBackup("registered", "2026-11", results[0].selectionSha256))?.bytes, bytes);
  const locked = await withHostedMarketMonthLock("2026-11", async (save) => {
    assert.deepEqual(await withHostedMarketMonthLock("2026-11", async () => true), { acquired: false });
    const otherMonth = await withHostedMarketMonthLock("2026-12", async () => true);
    assert.ok(otherMonth.acquired);
    return save("registered", bytes);
  });
  assert.ok(locked.acquired);
  assert.equal(locked.result.status, "already-saved");
  assert.ok((await withHostedMarketMonthLock("2026-11", async () => true)).acquired);
  await assert.rejects(withHostedMarketMonthLock("2026-11", async () => { throw new Error("fixture error"); }), /fixture error/);
  assert.ok((await withHostedMarketMonthLock("2026-11", async () => true)).acquired);
  assert.equal(await loadHostedMarketBackup("rehearsal", "2026-11", results[0].selectionSha256), null);
  await assert.rejects(saveHostedMarketBackup("registered", "2026-12", bytes));
  await assert.rejects(saveHostedMarketBackup("registered", "2026-11", Buffer.from("invalid")));
  const differentEncoding = gzipSync(gunzipSync(bytes), { level: 1 });
  assert.notEqual(sha256(bytes), sha256(differentEncoding));
  await assert.rejects(saveHostedMarketBackup("registered", "2026-11", differentEncoding), /conflicts/);
  writeFileSync(join(src, reports, "2026-12-02.json"), encode({ ...receipt, observedAt: "2026-12-02T11:00:00Z", nullDividendResponses: 0 }));
  const [second] = syncMarketBackups(src, out).staged;
  await saveHostedMarketBackup("registered", "2026-11", readFileSync(second.file));
  const attempts = await listHostedHoldingAttempts();
  assert.deepEqual(attempts.map(({ dividendRowsChecked }) => dividendRowsChecked), [undefined, true]);
  assert.deepEqual(attempts.map(({ month, quarter, series, day, status }) => ({ month, quarter, series, day, status })),
    ["2026-12-01", "2026-12-02"].map((day) => ({
      month: "2026-11", quarter: "2026q4", series: "public", day, status: "missing-source-responses",
    })));
  assert.equal((await listHostedMarketBackups("registered", "2026-11")).length, 2);
  assert.equal((await listHostedMarketBackups("registered")).length, 2);
  assert.equal((await listHostedMarketBackups("registered", "2026-12")).length, 0);
  const invalid = new Client({ connectionString: parsed.href });
  await invalid.connect();
  try {
    await invalid.query("update valuation_research_monthly_backups set holding_attempts = null where selection_sha256 = $1",
      [results[0].selectionSha256]);
    assert.deepEqual(await listHostedHoldingAttempts(), attempts);
    await assert.rejects(invalid.query(`insert into valuation_research_monthly_backups
      (kind, month, selection_sha256, payload_sha256, payload, benchmark, holding_receipts)
      values ('registered', '2026-11', $1, $2, $3, false, 0)`, ["a".repeat(64), "b".repeat(64), Buffer.from("x")]));
  } finally { await invalid.end(); }

  const workspace = join(root, "benchmark-work");
  const month = "2026-12";
  const benchmark = join(workspace, "prospective-benchmark-monthly", month);
  mkdirSync(benchmark, { recursive: true });
  const calendar = readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8")));
  const window = { from: "2026-11-30", through: "2026-12-31" };
  const sourcePin = (name: string, body: string) => {
    writeFileSync(join(benchmark, name), body);
    return { name, sha256: sha256(body) };
  };
  const originals = Array.from({ length: 8 }, (_, index) => sourcePin(`original-${index}.json`, `source ${index}`));
  const inputs = ["SPY", "MDY", "IJR"].map((id, index) => sourcePin(id + ".json", encode({
    schemaVersion: 1, id, currency: "USD", closeBasis: "nominal-regular-session-close", cashBasis: "post-split-share",
    closeSource: "fixture", actionSource: "fixture", closeSourceSha256s: [originals[index].sha256],
    actionSourceSha256s: [originals[index + 3].sha256], actionCoverage: window,
    closes: calendar.sessionsBetween(window.from, window.through).map(({ date }) => ({ session: date, close: 100 })), actions: [],
  })));
  const supportingFiles = [...originals, ...inputs];
  const normalization = sourcePin("normalization.json", encode({ schemaVersion: 1, ...window, benchmarkInputs: inputs, supportingFiles }));
  const verification = sourcePin("verification.json", encode({ schemaVersion: 1, ...window,
    lastClose: calendar.session(window.through).closeAt, normalizationReceiptSha256: normalization.sha256, sources: supportingFiles }));
  sourcePin("collection.json", encode({ schemaVersion: 1, ...window, startedAt: "2027-01-01T00:00:00Z",
    verifiedAt: "2027-01-01T00:01:00Z", sources: originals, verificationSha256: verification.sha256 }));

  now = Date.parse("2027-01-02T15:00:00Z");
  const clock = join(root, "clock.mjs");
  writeFileSync(clock, `Date.now = () => ${now};`);
  const hosted = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [
    "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types", "--import", clock,
    "scripts/valuation-research-hosted-benchmark.ts", ...args,
  ], { encoding: "utf8" }));
  assert.deepEqual(hosted("plan"), { status: "due", next: { month, ...window } });
  const saved = hosted("publish", month, workspace);
  assert.ok(saved.benchmark && saved.status === "saved");
  assert.equal(hosted("publish", month, workspace).status, "already-saved");
  assert.deepEqual(hosted("plan"), { status: "waiting-for-completed-month", next: null });
  assert.equal((await listHostedMarketBackups("registered", month))[0].benchmark, true);
});
