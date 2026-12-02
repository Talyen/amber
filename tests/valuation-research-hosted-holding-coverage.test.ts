import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { hostedHoldingCoverage } from "../scripts/valuation-research-hosted-holding-coverage.ts";
import { prepareHostedHoldingMonth } from "../scripts/valuation-research-hosted-holding-worker.ts";
import { restoreHostedMarketMonths } from "../scripts/valuation-research-hosted-market-restore.ts";
import { prospectiveQuarter, readProspectiveCalendar } from "../scripts/valuation-research-prospective-clock.ts";
import type { HostedMarketBackupKind, HostedMarketBackupMetadata } from "../scripts/valuation-research-monthly-backup-store.ts";
import type { HoldingSourceRoster } from "../scripts/valuation-research-public-holding-sources.ts";

test("hosted coverage replays monthly sources and preserves missing sessions and frozen differential weights", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2027-03-03T17:00:00Z"));
  const temp = mkdtempSync(join(tmpdir(), "amber-hosted-coverage-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const calendar = readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8")));
  const quarter = prospectiveQuarter(calendar, "2026q4");
  const ids = ["ISIN:US0000000001", "ISIN:US0000000002"];
  const roster: HoldingSourceRoster = {
    scope: { quarter: quarter.id, decision: quarter.decision, entry: quarter.entry },
    selected: ids.map((securityId, index) => ({ securityId, issuerId: String(index + 1).padStart(10, "0"),
      ticker: index ? "TWO" : "ONE", exchange: "NYSE", size: "large", classId: securityId.slice(5) })),
    portfolios: {
      candidate: { intended: [{ securityId: ids[0], weight: 0.7 }, { securityId: ids[1], weight: 0.3 }] },
      reference: { intended: [{ securityId: ids[0], weight: 0.1 }, { securityId: ids[1], weight: 0.9 }] },
    },
    decisionSha256: "a".repeat(64), entrySha256: "b".repeat(64), entryAttemptSha256: ["c".repeat(64)],
    portfolioSecurities: 2, entryStatuses: { [ids[0]]: "unresolved", [ids[1]]: "verified-unfilled" },
  };
  const revisions: (HostedMarketBackupMetadata & { month: string; bytes: Buffer })[] = [];
  const list = async (_kind: HostedMarketBackupKind, month?: string) => revisions.filter((row) => !month || row.month === month);
  const load = async (_kind: HostedMarketBackupKind, month: string, selection: string) => {
    const row = revisions.find((item) => item.month === month && item.selectionSha256 === selection);
    return row ? { bytes: row.bytes, sha256: row.sha256 } : null;
  };
  const collect = await prepareHostedHoldingMonth(join(temp, "collection"), join(temp, "staging"), quarter.id, "2027-01", {
    list, load, publicInput: async (root, id) => ({ status: "restored", quarter: id, path: root, sha256: "d".repeat(64) }),
    productEntries: async () => [quarter.id], roster: async () => roster,
    fetchSource: async (source, url) => {
      const ticker = url.includes("/ONE?") ? "ONE" : "TWO";
      return Buffer.from(JSON.stringify(source === "chart" ? { chart: { result: [{ meta: { symbol: ticker, exchangeName: "NYQ",
        currency: "USD", instrumentType: "EQUITY", exchangeTimezoneName: "America/New_York" }, timestamp: [],
        indicators: { quote: [{}] } }], error: null } } : { status: { rCode: 200 }, data: { dividends: { rows: [] } } }));
    },
  });
  assert.equal(collect.staged.length, 1);
  const backup = collect.staged[0], bytes = readFileSync(backup.file);
  revisions.push({ month: backup.month, selectionSha256: JSON.parse(gunzipSync(bytes).toString("utf8")).selectionSha256,
    sha256: backup.sha256, benchmark: false, holdingReceipts: backup.holdingReceipts, recordedAt: "2027-03-03T17:00:00Z", bytes });
  const restore: typeof restoreHostedMarketMonths = (root, months, options) =>
    restoreHostedMarketMonths(root, months, { ...options, list, load });
  for (const series of ["public", "product"] as const) {
    const result = await hostedHoldingCoverage(quarter.id, "2027-02-26", series, { readRoster: async () => roster, restore, delistings: async () => ({ leads: [], archivedIndexRows: 0, originalIndexRows: 0 }) });
    assert.equal(result.inputPins.length, 1);
    assert.equal(result.inputPins[0].month, "2027-01");
    assert.ok(result.missingWindowSessions.includes("2027-02-26"));
    assert.ok(result.rows[0].quoteGaps.includes("2027-01-04"));
    assert.equal(result.portfolios.candidate.quoteGapWeight, 0.7);
    assert.equal(result.portfolios.candidate.unresolvedEntryWeight, 0.7);
    assert.equal(result.portfolios.reference.quoteGapWeight, 0.1);
    assert.ok(Math.abs(result.comparisons[0].candidateExcessWeightNeedingReview - 0.6) < 1e-10);
    assert.equal(result.comparisons[0].sharedWeightNeedingReview, 0.1);
    assert.deepEqual(result.queue.map(({ securityId }) => securityId), [ids[0]]);
  }
});
