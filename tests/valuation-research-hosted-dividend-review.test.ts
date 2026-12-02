import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { hostedHoldingCoverage } from "../scripts/valuation-research-hosted-holding-coverage.ts";
import { reviewHostedDividendSources, summarizeHostedDividendSources } from "../scripts/valuation-research-hosted-dividend-review.ts";
import type { replay } from "../scripts/valuation-research-holding-collection.ts";
import { prepareHostedHoldingMonth } from "../scripts/valuation-research-hosted-holding-worker.ts";
import { restoreHostedMarketMonths } from "../scripts/valuation-research-hosted-market-restore.ts";
import { prospectiveQuarter, readProspectiveCalendar } from "../scripts/valuation-research-prospective-clock.ts";
import type { HostedMarketBackupKind, HostedMarketBackupMetadata } from "../scripts/valuation-research-monthly-backup-store.ts";
import type { HoldingSourceRoster } from "../scripts/valuation-research-public-holding-sources.ts";

test("hosted dividend review follows pinned monthly sources while withholding unverified wealth", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2027-02-03T17:00:00Z"));
  const temp = mkdtempSync(join(tmpdir(), "amber-hosted-dividend-review-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const calendar = readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8")));
  const scope = prospectiveQuarter(calendar, "2026q4");
  const ids = ["ISIN:US0000000001", "ISIN:US0000000002"];
  const roster: HoldingSourceRoster = {
    scope: { quarter: scope.id, decision: scope.decision, entry: scope.entry },
    selected: ids.map((securityId, index) => ({ securityId, issuerId: String(index + 1).padStart(10, "0"),
      ticker: index ? "TWO" : "ONE", exchange: "NYSE", size: "large", classId: securityId.slice(5) })),
    portfolios: { sample: { intended: ids.map((securityId) => ({ securityId, weight: 0.5 })) } },
    decisionSha256: "a".repeat(64), entrySha256: "b".repeat(64), entryAttemptSha256: ["c".repeat(64)], portfolioSecurities: 2,
  };
  const revisions: (HostedMarketBackupMetadata & { month: string; bytes: Buffer })[] = [];
  const list = async (_kind: HostedMarketBackupKind, month?: string) => revisions.filter((row) => !month || row.month === month);
  const load = async (_kind: HostedMarketBackupKind, month: string, selection: string) => {
    const row = revisions.find((item) => item.month === month && item.selectionSha256 === selection);
    return row ? { bytes: row.bytes, sha256: row.sha256 } : null;
  };
  const timestamp = Date.parse("2027-01-20T14:30:00Z") / 1000;
  const collect = await prepareHostedHoldingMonth(join(temp, "collection"), join(temp, "staging"), scope.id, "2027-01", {
    list, load, publicInput: async (root, id) => ({ status: "restored", quarter: id, path: root, sha256: "d".repeat(64) }),
    productEntries: async () => [], roster: async () => roster,
    fetchSource: async (source, url) => {
      const ticker = url.includes("/ONE?") || url.includes("/ONE/") ? "ONE" : "TWO";
      return Buffer.from(JSON.stringify(source === "chart" ? { chart: { result: [{
        meta: { symbol: ticker, exchangeName: "NYQ", currency: "USD", instrumentType: "EQUITY", exchangeTimezoneName: "America/New_York" },
        timestamp: [timestamp], indicators: { quote: [{ close: [12.34], volume: [ticker === "ONE" ? 100 : 0] }] },
        events: { dividends: { item: { date: timestamp, amount: 0.5 } } },
      }], error: null } } : { status: { rCode: 200 }, data: { dividends: { rows: [{
        exOrEffDate: "01/20/2027", type: "Cash", amount: ticker === "ONE" ? "$0.50" : "$0.75", currency: "USD",
      }] } } }));
    },
  });
  const backup = collect.staged[0], bytes = readFileSync(backup.file);
  revisions.push({ month: backup.month, selectionSha256: JSON.parse(gunzipSync(bytes).toString("utf8")).selectionSha256,
    sha256: backup.sha256, benchmark: false, holdingReceipts: backup.holdingReceipts, recordedAt: "2027-02-03T17:00:00Z", bytes });
  const restore: typeof restoreHostedMarketMonths = (root, months, options) =>
    restoreHostedMarketMonths(root, months, { ...options, list, load });
  const result = await hostedHoldingCoverage(scope.id, "2027-01-29", "public", {
    readRoster: async () => roster, restore,
    delistings: async () => ({ archivedIndexRows: 1, originalIndexRows: 1, leads: [{
      issuerId: "0000000001", issuerName: "Example", filedDate: "2027-01-22", form: "25-NSE",
      filingUrl: "https://www.sec.gov/Archives/edgar/data/1/example.txt", indexDate: "2027-01-22",
      sourceSha256: "f".repeat(64), recordedAt: "2027-01-25T10:00:00.000Z",
      sourceVerifiedAt: "2027-01-25T10:00:00.000Z", evidence: "replayed-original-index",
    }] }),
  });
  assert.equal(result.delistingIndexCoverage.originalIndexRows, 1);
  assert.equal(result.portfolios.sample.delistingNoticeLeadWeight, 0.5);
  const [first, second] = result.dividendReview.events;
  assert.equal(first.securityId, ids[0]);
  assert.equal(first.classId, ids[0].slice(5));
  assert.equal(first.exDate, "2027-01-20");
  assert.equal(first.cashSourceStatus, "amount-agrees");
  assert.equal(first.chartCloseLead, 12.34);
  assert.match(first.chartSha256!, /^[a-f0-9]{64}$/);
  assert.match(first.dividendSha256!, /^[a-f0-9]{64}$/);
  assert.match(first.holdingReceiptSha256, /^[a-f0-9]{64}$/);
  assert.ok(first.blockers.includes("security-class-continuity-unverified"));
  assert.ok(first.blockers.includes("official-reinvestment-close-unverified"));
  assert.ok(!first.blockers.includes("cash-source-disagreement"));
  assert.equal(second.cashSourceStatus, "review");
  assert.equal(second.chartCloseLead, null);
  assert.ok(second.blockers.includes("cash-source-disagreement"));
  assert.ok(second.blockers.includes("exact-session-chart-close-unavailable"));
  assert.deepEqual(result.dividendReview.counts, { events: 2, postEntryEvents: 2, matchedAmountAndChartCloseLeads: 1 });
  assert.deepEqual(result.dividendReview.portfolios.sample,
    { dividendLeadIntendedWeight: 1, matchedAmountAndChartCloseLeadIntendedWeight: 0.5 });
  const unfilled = summarizeHostedDividendSources({ ...roster, entryStatuses: { [ids[0]]: "verified-unfilled" } },
    result.dividendReview.events, "2027-01-29");
  assert.equal(unfilled.counts.postEntryEvents, 1);
  assert.deepEqual(unfilled.portfolios.sample,
    { dividendLeadIntendedWeight: 0.5, matchedAmountAndChartCloseLeadIntendedWeight: 0 });
  assert.equal(summarizeHostedDividendSources(roster, result.dividendReview.events, "2027-01-19").counts.events, 0);
  const capture = collect.results[0];
  assert.equal(capture.status, "collected");
  if (capture.status !== "collected") throw new Error("Missing synthetic capture.");
  const sources = join(temp, "collection", "prospective-market-holding-monthly", "sources", "2027-01-01_2027-01-31");
  const reportPath = join(temp, "collection", "prospective-market-holding-monthly", "reports", scope.id, "2027-01",
    `report-${capture.receipt.reportSha256}.json`);
  const report = JSON.parse(readFileSync(reportPath, "utf8")) as Awaited<ReturnType<typeof replay>>;
  const weekend = structuredClone(report);
  weekend.rows[0].cashLeads[0].date = "2027-01-23";
  const weekendLead = reviewHostedDividendSources(sources, capture.receipt, "e".repeat(64), weekend)[0];
  assert.equal(weekendLead.chartCloseLead, null);
  assert.ok(weekendLead.blockers.includes("ex-date-not-a-registered-session"));
  const chartPath = join(sources, "chart-ONE.json");
  const pin = JSON.parse(readFileSync(chartPath, "utf8"));
  pin.sha256 = "f".repeat(64);
  writeFileSync(chartPath, JSON.stringify(pin));
  assert.throws(() => reviewHostedDividendSources(sources, capture.receipt, "e".repeat(64), report));
});
