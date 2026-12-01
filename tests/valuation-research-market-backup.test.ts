import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { encode, sha256 } from "../scripts/valuation-research-engine-archive.ts";
import { restoreMarketBackup, syncMarketBackups } from "../scripts/valuation-research-market-backup.ts";

test("an empty local archive does not require the cloud backup folder", (t) => {
  const temp = mkdtempSync(join(tmpdir(), "amber-market-backup-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  assert.deepEqual(syncMarketBackups(temp, join(temp, "offline")), {
    status: "waiting-for-market-evidence", staged: [], alreadyStaged: 0,
  });
});

test("market backups retain each original monthly receipt and reject modified pinned sources", (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-12-03T12:00:00Z"));
  const temp = mkdtempSync(join(tmpdir(), "amber-market-backup-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const input = join(temp, "input");
  const destination = join(temp, "backup");
  const sourceFolder = "prospective-market-holding-monthly/sources/2026-11-02_2026-11-30";
  const reportFolder = "prospective-market-holding-monthly/reports/2026q4/2026-11";
  for (const path of [destination, join(input, sourceFolder), join(input, reportFolder)]) {
    mkdirSync(path, { recursive: true });
  }
  const raw = Buffer.from("{}");
  const source = encode({ url: "https://example.com/chart", observedAt: "2026-12-01T10:00:00Z",
    sha256: sha256(raw), gzipBase64: gzipSync(raw).toString("base64") });
  const sourceName = "chart-AAA.json";
  writeFileSync(join(input, sourceFolder, sourceName), source);
  const report = encode({ rows: [{ ticker: "AAA", chartSha256: sha256(raw), dividendSha256: null }] });
  writeFileSync(join(input, reportFolder, `report-${sha256(report)}.json`), report);
  const receipt = { schemaVersion: 1, mode: "collect", quarter: "2026q4", month: "2026-11", from: "2026-11-02",
    through: "2026-11-30", observedAt: "2026-12-01T11:00:00Z", reportSha256: sha256(report),
    status: "missing-source-responses", missingSourceResponses: 1,
    sourceReceiptsSha256: sha256(encode([[sourceName, sha256(source)]])) };
  writeFileSync(join(input, reportFolder, "2026-12-01.json"), encode(receipt));

  const [first] = syncMarketBackups(input, destination).staged;
  assert.equal(first.members, 4);
  assert.equal(syncMarketBackups(input, destination).alreadyStaged, 1);
  writeFileSync(join(input, reportFolder, "2026-12-02.json"), encode({ ...receipt, observedAt: "2026-12-02T11:00:00Z" }));
  const [second] = syncMarketBackups(input, destination).staged;
  assert.equal(second.members, 5);
  assert.equal(second.holdingReceipts, 2);
  assert.ok(existsSync(first.file));

  const target = join(temp, "restore");
  assert.equal(restoreMarketBackup(second.file, target, second.sha256).status, "restored-and-verified");
  assert.equal(readFileSync(join(target, sourceFolder, sourceName), "utf8"), source);
  assert.equal(readFileSync(join(target, reportFolder, "2026-12-01.json"), "utf8"), encode(receipt));
  const changed = JSON.parse(gunzipSync(readFileSync(second.file)).toString("utf8"));
  const replacement = Buffer.from("Modified");
  changed.members[join(sourceFolder, sourceName)] = { sha256: sha256(replacement), data: replacement.toString("base64") };
  const packed = gzipSync(encode(changed));
  const corrupt = join(temp, "modified.json.gz");
  writeFileSync(corrupt, packed);
  const rejected = join(temp, "rejected");
  assert.throws(() => restoreMarketBackup(corrupt, rejected, sha256(packed)), /Archived holding source receipts changed/);
  assert.ok(!existsSync(rejected));
});
