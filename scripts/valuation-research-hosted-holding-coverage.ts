import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exchangeDate } from "../src/lib/market-price.ts";
import { loadHostedDelistingEvidence, type DelistingEvidence, type DelistingLead } from "./valuation-research-delisting-store.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { restoreHostedPublicHoldingInput } from "./valuation-research-hosted-holding-input.ts";
import { reviewHostedDividendSources, summarizeHostedDividendSources } from "./valuation-research-hosted-dividend-review.ts";
import { restoreHostedMarketMonths } from "./valuation-research-hosted-market-restore.ts";
import {
  archiveName, names, replay, reportFolder, rosterReader, sourceFolder, type HoldingSeries, type Receipt, type RosterReader,
} from "./valuation-research-holding-collection.ts";
import { readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";
import type { HoldingSourceRoster } from "./valuation-research-public-holding-sources.ts";

const calendarFile = "research/valuation/prospective-calendar.json";
type Calendar = ReturnType<typeof readProspectiveCalendar>;
type Window = { receipt: Receipt; receiptSha256: string; report: Awaited<ReturnType<typeof replay>>;
  dividendReview?: ReturnType<typeof reviewHostedDividendSources> };

// A notice filed before formation can still refer to an upcoming issuer exit.
// It remains a lead, not an inference about the selected security class.
function delistingLookback(decisionDate: string) {
  return new Date(Date.parse(decisionDate) - 90 * 86_400_000).toISOString().slice(0, 10);
}

function monthsBetween(from: string, through: string) {
  const months: string[] = [];
  for (const date = new Date(from.slice(0, 7) + "-01T00:00:00Z"); date.toISOString().slice(0, 7) <= through.slice(0, 7);
    date.setUTCMonth(date.getUTCMonth() + 1)) months.push(date.toISOString().slice(0, 7));
  return months;
}

async function readWindows(root: string, quarter: string, months: readonly string[], series: HoldingSeries,
  calendar: Calendar, readRoster: RosterReader, observedBy: number) {
  const output = join(root, archiveName);
  const windows: Window[] = [];
  for (const month of months) {
    const directory = reportFolder(output, quarter, month, series);
    for (const name of names(directory).filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name)).reverse()) {
      const bytes = readFileSync(join(directory, name));
      const receipt = JSON.parse(bytes.toString("utf8")) as Receipt;
      const observed = Date.parse(receipt.observedAt);
      assert.ok(Number.isFinite(observed));
      if (observed > observedBy) continue;
      assert.equal(receipt.mode, "collect");
      assert.equal(receipt.quarter, quarter);
      assert.equal(receipt.month, month);
      const source = sourceFolder(output, receipt);
      const report = await replay(directory, source, readRoster, calendar, receipt);
      const receiptSha256 = sha256(bytes);
      windows.push({ receipt, receiptSha256, report, dividendReview: reviewHostedDividendSources(source, receipt, receiptSha256, report) });
      break;
    }
  }
  return windows;
}

export function buildHostedHoldingCoverage(roster: HoldingSourceRoster, windows: readonly Window[], calendar: Calendar,
  through: string, observedBy: number, delistings: DelistingEvidence = { leads: [], archivedIndexRows: 0, originalIndexRows: 0 }) {
  const { decision, entry, quarter } = roster.scope;
  assert.ok(through >= entry.date && Date.parse(calendar.session(through).closeAt) <= observedBy);
  const sessions = calendar.sessionsBetween(decision.date, through).map(({ date }) => date);
  const relevant = new Set(sessions);
  const covered = new Set<string>();
  const rows = new Map(roster.selected.map((row) => [row.securityId, {
    ...row, quoteGaps: [] as string[], dividendHistoryGaps: [] as string[],
    cashLeads: [] as Window["report"]["rows"][number]["cashLeads"],
    otherActionLeads: [] as NonNullable<Window["report"]["rows"][number]["chart"]>["events"],
    delistingNotices: [] as DelistingLead[],
  }]));
  assert.equal(rows.size, roster.selected.length);
  const inputPins = [];
  for (const { receipt, receiptSha256, report } of windows) {
    assert.equal(receipt.quarter, quarter);
    assert.equal(receipt.decisionSha256, roster.decisionSha256);
    assert.ok(Date.parse(receipt.observedAt) <= observedBy);
    const dates = report.sessions.filter((date) => relevant.has(date));
    for (const date of dates) {
      assert.ok(!covered.has(date), "Holding review windows overlap.");
      covered.add(date);
    }
    if (!dates.length) continue;
    assert.equal(report.rows.length, rows.size);
    assert.equal(new Set(report.rows.map(({ securityId }) => securityId)).size, rows.size);
    for (const input of report.rows) {
      const holding = rows.get(input.securityId);
      assert.ok(holding && input.issuerId === holding.issuerId && input.classId === holding.classId &&
        input.ticker === holding.ticker && input.exchange === holding.exchange, "Holding identity differs from its frozen roster.");
      const absent = new Set(input.chart?.missingSessions ?? dates);
      holding.quoteGaps.push(...dates.filter((date) => absent.has(date)));
      if (!input.dividends) holding.dividendHistoryGaps.push(...dates);
      holding.cashLeads.push(...input.cashLeads.filter(({ date }) => relevant.has(date)));
      holding.otherActionLeads.push(...(input.chart?.events.filter(({ date, kind }) => relevant.has(date) && kind !== "dividends") ?? []));
    }
    inputPins.push({ month: receipt.month, receiptSha256, reportSha256: receipt.reportSha256,
      sourceReceiptsSha256: receipt.sourceReceiptsSha256, entrySha256: receipt.entrySha256 });
  }
  // Form 25 is an issuer-level lead; it does not establish that this share class
  // exited, the effective session, or any recovery value.
  for (const lead of delistings.leads) {
    assert.ok(Date.parse(lead.recordedAt) <= observedBy &&
      (!lead.sourceVerifiedAt || Date.parse(lead.sourceVerifiedAt) <= observedBy));
    if (lead.filedDate < delistingLookback(decision.date) || lead.filedDate > through) continue;
    for (const holding of rows.values()) if (holding.issuerId === lead.issuerId) holding.delistingNotices.push(lead);
  }
  const missingWindowSessions = sessions.filter((date) => !covered.has(date));
  for (const row of rows.values()) {
    row.quoteGaps.push(...missingWindowSessions);
    row.dividendHistoryGaps.push(...missingWindowSessions);
    row.quoteGaps.sort();
    row.dividendHistoryGaps.sort();
  }
  const flags = new Map([...rows].map(([id, row]) => {
    const unfilled = roster.entryStatuses?.[id] === "verified-unfilled";
    const execution = (date: string) => date >= entry.date;
    const later = (date: string) => date > entry.date;
    return [id, {
      unresolvedEntry: roster.entryStatuses?.[id] === "unresolved",
      quoteGap: !unfilled && row.quoteGaps.some(execution),
      dividendHistoryGap: !unfilled && row.dividendHistoryGaps.some(execution),
      cashActionLead: !unfilled && row.cashLeads.some(({ date }) => later(date)),
      cashSourceDisagreement: !unfilled && row.cashLeads.some(({ date, status }) => later(date) && status === "review"),
      otherActionLead: !unfilled && row.otherActionLeads.some(({ date }) => later(date)),
      delistingNoticeLead: !unfilled && row.delistingNotices.length > 0,
      delistingIdentityMissing: !unfilled && (!row.issuerId || !/^\d{10}$/.test(row.issuerId)),
    }] as const;
  }));
  const portfolios = Object.fromEntries(Object.entries(roster.portfolios).map(([name, portfolio]) => {
    const sums = { intendedWeight: 0, unresolvedEntryWeight: 0, quoteGapWeight: 0, dividendHistoryGapWeight: 0,
      cashActionLeadWeight: 0, cashSourceDisagreementWeight: 0, otherActionLeadWeight: 0, delistingNoticeLeadWeight: 0, delistingIdentityMissingWeight: 0 };
    for (const { securityId, weight } of portfolio.intended) {
      const flag = flags.get(securityId);
      assert.ok(flag && Number.isFinite(weight) && weight >= 0, "Invalid frozen holding weight.");
      sums.intendedWeight += weight;
      for (const key of ["unresolvedEntry", "quoteGap", "dividendHistoryGap", "cashActionLead",
        "cashSourceDisagreement", "otherActionLead", "delistingNoticeLead", "delistingIdentityMissing"] as const) if (flag[key]) sums[`${key}Weight`] += weight;
    }
    return [name, sums];
  }));
  const reasons = new Map([...flags].map(([id, flag]) => [id, Object.entries(flag).filter(([, value]) => value).map(([key]) => key)]));
  const portfolioNames = Object.keys(roster.portfolios).sort();
  const portfolioWeights = new Map(portfolioNames.map((name) => {
    const intended = roster.portfolios[name].intended;
    const weights = new Map(intended.map(({ securityId, weight }) => [securityId, weight]));
    assert.equal(weights.size, intended.length, "A frozen portfolio repeats a security.");
    return [name, weights] as const;
  }));
  const comparisons = portfolioNames.flatMap((candidate, index) => portfolioNames.slice(index + 1).map((reference) => {
    const first = portfolioWeights.get(candidate)!;
    const second = portfolioWeights.get(reference)!;
    let candidateExcessWeightNeedingReview = 0, referenceExcessWeightNeedingReview = 0, sharedWeightNeedingReview = 0;
    for (const [id, issues] of reasons) {
      if (!issues.length) continue;
      const a = first.get(id) ?? 0, b = second.get(id) ?? 0;
      sharedWeightNeedingReview += Math.min(a, b);
      candidateExcessWeightNeedingReview += Math.max(a - b, 0);
      referenceExcessWeightNeedingReview += Math.max(b - a, 0);
    }
    return { candidate, reference, candidateExcessWeightNeedingReview,
      referenceExcessWeightNeedingReview, sharedWeightNeedingReview };
  }));
  const queue = [...rows.values()].flatMap((row) => {
    const issues = reasons.get(row.securityId)!;
    if (!issues.length) return [];
    const weights = Object.fromEntries(Object.entries(roster.portfolios).flatMap(([name, portfolio]) => {
      const weight = portfolio.intended.find(({ securityId }) => securityId === row.securityId)?.weight;
      return weight === undefined ? [] : [[name, weight]];
    }));
    return [{ securityId: row.securityId, ticker: row.ticker, issues, weights }];
  });
  return { schemaVersion: 1, quarter, decisionSha256: roster.decisionSha256, entrySha256: roster.entrySha256,
    through, observedAt: new Date(observedBy).toISOString(), scope: "Source leads and gaps; shareholder wealth remains unverified.",
    calendarSessions: sessions.length, missingWindowSessions, inputPins, portfolios, comparisons, queue,
    delistingIndexCoverage: { from: delistingLookback(decision.date), through: exchangeDate(observedBy), archivedIndexRows: delistings.archivedIndexRows, originalIndexRows: delistings.originalIndexRows,
      securitiesWithoutIssuerCik: [...rows.values()].filter(({ issuerId }) => !issuerId || !/^\d{10}$/.test(issuerId)).length,
      scope: "Matches only the indexed filing CIK. Exchange-filed notices, absent indexes and unreplayed indexes can leave gaps; no match does not prove no notice." },
    rows: [...rows.values()] };
}

type Options = {
  restore?: typeof restoreHostedMarketMonths;
  publicInput?: typeof restoreHostedPublicHoldingInput;
  readRoster?: RosterReader;
  delistings?: typeof loadHostedDelistingEvidence;
  now?: number;
};

/** Replay archived source responses against the frozen public or product roster. */
export async function hostedHoldingCoverage(quarter: string, through: string, series: HoldingSeries, options: Options = {}) {
  assert.match(quarter, /^\d{4}q[1-4]$/);
  assert.ok(series === "public" || series === "product");
  const now = options.now ?? Date.now();
  const calendar = readProspectiveCalendar(JSON.parse(readFileSync(calendarFile, "utf8")));
  const root = mkdtempSync(join(tmpdir(), "amber-hosted-holding-review-"));
  try {
    if (series === "public" && !options.readRoster) {
      const capture = await (options.publicInput ?? restoreHostedPublicHoldingInput)(root, quarter);
      assert.equal(capture.status, "restored", "A hosted public entry capture is required.");
    }
    const readRoster = options.readRoster ?? rosterReader(root, calendar, quarter, series);
    const roster = await readRoster();
    assert.equal(roster.scope.quarter, quarter);
    assert.ok(through >= roster.scope.entry.date && through <= exchangeDate(now));
    const months = monthsBetween(roster.scope.decision.date, through);
    const revisions = await (options.restore ?? restoreHostedMarketMonths)(root, months, {
      include: (revision) => revision.holdingReceipts > 0 && Date.parse(revision.recordedAt) <= now,
      directories: ["prospective-market-holding-monthly"],
    });
    const windows = await readWindows(root, quarter, months, series, calendar, readRoster, now);
    const issuerIds = [...new Set(roster.selected.flatMap(({ issuerId }) => issuerId && /^\d{10}$/.test(issuerId) ? [issuerId] : []))];
    const delistings = await (options.delistings ?? loadHostedDelistingEvidence)(delistingLookback(roster.scope.decision.date), exchangeDate(now), now, issuerIds);
    const dividendReview = summarizeHostedDividendSources(roster, windows.flatMap((window) => window.dividendReview ?? []), through);
    return { series, ...buildHostedHoldingCoverage(roster, windows, calendar, through, now, delistings),
      dividendReview,
      backups: revisions.map(({ month, selectionSha256, sha256: digest }) => ({ month, selectionSha256, sha256: digest })) };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

if (import.meta.main) {
  const [series, quarter, through, ...extra] = process.argv.slice(2);
  assert.ok(!extra.length && (series === "public" || series === "product") && quarter && through,
    "Use public|product QUARTER THROUGH_SESSION.");
  try { console.log(encode(await hostedHoldingCoverage(quarter, through, series))); }
  catch (error) {
    const code = (error as { code?: unknown })?.code;
    console.error(typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? `Hosted holding review failed (SQLSTATE ${code}).` :
      error instanceof Error ? error.message : "Hosted holding review failed.");
    process.exitCode = 1;
  }
}
