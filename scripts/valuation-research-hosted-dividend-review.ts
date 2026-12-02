import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { sha256 } from "./valuation-research-engine-archive.ts";
import type { replay, Receipt } from "./valuation-research-holding-collection.ts";
import type { HoldingSourceRoster } from "./valuation-research-public-holding-sources.ts";
import { completedDailyCloses, type YahooChartResult } from "./sync-prices.ts";

type Report = Awaited<ReturnType<typeof replay>>;
type ChartPin = { url: string; observedAt: string; sha256: string; gzipBase64: string };
type ChartResponse = { chart?: { result?: YahooChartResult[]; error?: unknown } };

/**
 * Ex-date marks are leads from the same ticker-based chart as the cash event.
 * They are not identity, official-close, action-completeness, or wealth proof.
 * The caller has replayed the monthly report and its original source pins.
 */
export function reviewHostedDividendSources(sourceDirectory: string, receipt: Receipt, receiptSha256: string, report: Report) {
  assert.match(receiptSha256, /^[a-f0-9]{64}$/);
  const rows = [];
  for (const holding of report.rows) {
    if (!holding.cashLeads.length) continue;
    let closes: ReturnType<typeof completedDailyCloses> = [];
    if (holding.chart && holding.chartSha256) {
      assert.match(holding.ticker, /^[A-Z0-9]+(?:[.-][A-Z0-9]+)?$/);
      const pin = JSON.parse(readFileSync(join(sourceDirectory, `chart-${holding.ticker}.json`), "utf8")) as ChartPin;
      assert.equal(pin.sha256, holding.chartSha256);
      assert.ok(Date.parse(pin.observedAt) <= Date.parse(receipt.observedAt));
      const bytes = gunzipSync(Buffer.from(pin.gzipBase64, "base64"));
      assert.equal(sha256(bytes), pin.sha256);
      const chart = (JSON.parse(bytes.toString("utf8")) as ChartResponse).chart;
      assert.ok(!chart?.error && chart?.result?.[0]);
      closes = completedDailyCloses(chart.result[0], (Date.parse(receipt.through) + 2 * 86_400_000) / 1000);
    }
    for (const lead of holding.cashLeads) {
      const exact = closes.filter(({ date, volume }) => date === lead.date && typeof volume === "number" && volume > 0);
      const session = report.sessions.includes(lead.date);
      const blockers = ["security-class-continuity-unverified", "issuer-filing-unverified",
        "official-reinvestment-close-unverified", "other-corporate-actions-unverified"];
      if (lead.status !== "amount-agrees") blockers.push("cash-source-disagreement");
      if (!session) blockers.push("ex-date-not-a-registered-session");
      if (!session || exact.length !== 1) blockers.push("exact-session-chart-close-unavailable");
      rows.push({ securityId: holding.securityId, issuerId: holding.issuerId, classId: holding.classId,
        ticker: holding.ticker, exchange: holding.exchange, exDate: lead.date,
        cashSourceStatus: lead.status, chartAmounts: lead.chartAmounts, reported: lead.reported,
        chartCloseLead: session && exact.length === 1 ? exact[0].price : null,
        chartSha256: holding.chartSha256, dividendSha256: holding.dividendSha256,
        holdingReceiptSha256: receiptSha256, sourceReportSha256: receipt.reportSha256, blockers });
    }
  }
  return rows;
}

export function summarizeHostedDividendSources(roster: HoldingSourceRoster,
  events: ReturnType<typeof reviewHostedDividendSources>, through: string) {
  const relevant = events.filter(({ exDate }) => exDate <= through);
  const execution = relevant.filter(({ exDate, securityId }) => exDate > roster.scope.entry.date &&
    roster.entryStatuses?.[securityId] !== "verified-unfilled");
  const withEvents = new Set(execution.map(({ securityId }) => securityId));
  const withMatchedAmountAndClose = new Set(execution.filter(({ cashSourceStatus, chartCloseLead }) =>
    cashSourceStatus === "amount-agrees" && chartCloseLead !== null).map(({ securityId }) => securityId));
  const portfolios = Object.fromEntries(Object.entries(roster.portfolios).map(([name, { intended }]) => [name, {
    dividendLeadIntendedWeight: intended.reduce((total, { securityId, weight }) => total + (withEvents.has(securityId) ? weight : 0), 0),
    matchedAmountAndChartCloseLeadIntendedWeight: intended.reduce((total, { securityId, weight }) =>
      total + (withMatchedAmountAndClose.has(securityId) ? weight : 0), 0),
  }]));
  return { scope: "Pinned ticker-source leads; identity, official close, and shareholder wealth remain unverified.",
    counts: { events: relevant.length, postEntryEvents: execution.length,
      matchedAmountAndChartCloseLeads: execution.filter(({ cashSourceStatus, chartCloseLead }) =>
        cashSourceStatus === "amount-agrees" && chartCloseLead !== null).length }, portfolios, events: relevant };
}
