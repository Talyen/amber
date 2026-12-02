import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { exchangeDate } from "../src/lib/market-price.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { readProductHoldingRoster } from "./valuation-research-product-holding-roster.ts";
import { prospectiveQuarter, readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";
import {
  buildHoldingSourceReport, holdingDividendHistoryBasis, holdingSourceFetcher, holdingSourceReader, holdingSourceWindow, readHoldingSourceRoster, saveHoldingFile,
  type HoldingSourceRoster,
} from "./valuation-research-public-holding-sources.ts";
import { missingHoldingResponses, readArchivedHoldingFiles, sourceReceiptDigest, wantedSources } from "./valuation-research-public-holding-files.ts";
import { isDate, type ExchangeSession, type ResearchCalendar } from "./valuation-research-time.ts";

export const archiveName = "prospective-market-holding-monthly";
export const firstQuarter = "2026q4";
export const recurringPrefix = "prospective-quarterly-live-";
export const quarterPattern = /^\d{4}q[1-4]$/;
export const maximumHoldingAttempts = 3;
export const calendarFile = "research/valuation/prospective-calendar.json";
export const registrationFile = "research/valuation/prospective-registration.json";
export type Month = { month: string; from: string; through: string };
type Cohort = { decision: ExchangeSession; entry: ExchangeSession };
export type HoldingSeries = "public" | "product";
export type RosterReader = (attempts?: readonly string[], pin?: { sha256: string; observedBy: number }) =>
  HoldingSourceRoster | Promise<HoldingSourceRoster>;
type Report = Awaited<ReturnType<typeof buildHoldingSourceReport>>;
export type Receipt = Month & {
  schemaVersion: 1; mode: "collect" | "rehearse"; quarter: string;
  dividendHistoryBasis?: typeof holdingDividendHistoryBasis;
  observedAt: string; decisionSha256: string; entrySha256: string; entryAttempts: string[];
  portfolioSecurities: number; forecastOnlySecurities: number;
  status: "captured" | "missing-source-responses"; missingSourceResponses: number;
  nullDividendResponses?: number;
  reportSha256: string; sourceReceiptsSha256: string;
};
export const names = (path: string) => existsSync(path) ? readdirSync(path).sort() : [];
export const read = <T>(path: string) => JSON.parse(readFileSync(path, "utf8")) as T;

export function holdingSourceMonths(calendar: ResearchCalendar, cohort: Cohort, longestYears: number, now: number) {
  if (now <= Date.parse(cohort.entry.closeAt)) return [];
  const startMonth = cohort.decision.date.slice(0, 7);
  const currentMonth = exchangeDate(now).slice(0, 7);
  const latest = calendar.coveredAnniversaryClose(cohort.entry.date, longestYears)?.date;
  const terminal = latest && Date.parse(calendar.session(latest).closeAt) < now ? latest.slice(0, 7) : null;
  const result: Month[] = [];
  for (const monthStart = new Date(startMonth + "-01T00:00:00Z"); ;
    monthStart.setUTCMonth(monthStart.getUTCMonth() + 1)) {
    const start = monthStart.toISOString().slice(0, 10);
    const month = start.slice(0, 7);
    if (month >= currentMonth && month !== terminal) break;
    const end = new Date(Date.UTC(monthStart.getUTCFullYear(), monthStart.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
    if (latest && start > latest) break;
    const from = start < cohort.decision.date ? cohort.decision.date : start;
    const through = latest && latest < end ? latest : end;
    if (through > calendar.through) break;
    if (calendar.sessionsBetween(from, through).length) result.push({ month, from, through });
  }
  return result;
}

export function publicHoldingCohortPath(root: string, quarter: string) {
  assert.match(quarter, quarterPattern);
  return join(root, quarter === firstQuarter ? "prospective-public-live-2026q4" : recurringPrefix + quarter);
}

export function reportQuarterFolder(root: string, quarter: string, series: HoldingSeries) {
  assert.match(quarter, quarterPattern);
  return join(root, series === "product" ? "product-reports" : "reports", quarter);
}

export function reportFolder(root: string, quarter: string, month: string, series: HoldingSeries) {
  assert.ok(isDate(month + "-01"));
  return join(reportQuarterFolder(root, quarter, series), month);
}

export function sourceFolder(root: string, { from, through }: Month) {
  assert.ok(isDate(from) && isDate(through));
  return join(root, "sources", `${from}_${through}`);
}

export function rosterReader(root: string, calendar: ResearchCalendar, quarter: string, series: HoldingSeries): RosterReader {
  if (series === "public") return (attempts) => readHoldingSourceRoster(publicHoldingCohortPath(root, quarter), calendar, attempts, true);
  const product = new Map<string, Promise<HoldingSourceRoster>>();
  return (_, pin) => {
    const key = pin ? `${pin.sha256}/${pin.observedBy}` : "current";
    const roster = product.get(key) ?? readProductHoldingRoster(prospectiveQuarter(calendar, quarter), pin);
    product.set(key, roster);
    return roster;
  };
}

export function reportName(digest: string) {
  assert.match(digest, /^[a-f0-9]{64}$/);
  return `report-${digest}.json`;
}

export async function replay(folder: string, source: string, readRoster: RosterReader, calendar: ResearchCalendar, receipt: Receipt) {
  assert.ok(receipt.schemaVersion === 1 && (receipt.mode === "collect" || receipt.mode === "rehearse"));
  const { bytes, wanted } = readArchivedHoldingFiles(folder, source, receipt);
  const observedBy = Date.parse(receipt.observedAt);
  const roster = await readRoster(receipt.entryAttempts, { sha256: receipt.entrySha256, observedBy });
  assert.deepEqual(roster.entryAttemptSha256, receipt.entryAttempts);
  assert.equal(roster.scope.quarter, receipt.quarter);
  assert.equal(roster.decisionSha256, receipt.decisionSha256);
  assert.equal(roster.entrySha256, receipt.entrySha256);
  assert.equal(roster.portfolioSecurities, receipt.portfolioSecurities);
  assert.equal(roster.selected.length - roster.portfolioSecurities, receipt.forecastOnlySecurities);
  const window = holdingSourceWindow(calendar, receipt.from, receipt.through);
  assert.ok(window.lastClose <= observedBy && observedBy <= Date.now());
  const reader = holdingSourceReader(source, window.lastClose, undefined, wanted, observedBy);
  const report = await buildHoldingSourceReport(roster, window, receipt.mode, reader, receipt.dividendHistoryBasis);
  assert.equal(encode(report), bytes.toString("utf8"));
  assert.equal(missingHoldingResponses(report), receipt.missingSourceResponses);
  if (receipt.nullDividendResponses !== undefined) {
    assert.equal(receipt.nullDividendResponses, report.rows.filter((row) => row.nasdaqReturnedNull).length);
  }
  assert.equal(receipt.missingSourceResponses || receipt.nullDividendResponses ? "missing-source-responses" : "captured", receipt.status);
  return report;
}

export async function archiveReport(folder: string, source: string, calendar: ResearchCalendar, roster: HoldingSourceRoster,
  month: string, report: Report, attempt: string) {
  const reportSha256 = sha256(encode(report));
  const missingSourceResponses = missingHoldingResponses(report);
  const nullDividendResponses = report.rows.filter((row) => row.nasdaqReturnedNull).length;
  const receipt: Receipt = { schemaVersion: 1, mode: report.mode, quarter: report.quarter, month, from: report.from, through: report.through,
    ...(report.dividendHistoryBasis ? { dividendHistoryBasis: report.dividendHistoryBasis } : {}),
    observedAt: new Date(Date.now()).toISOString(), decisionSha256: report.decisionSha256, entrySha256: report.entrySha256,
    entryAttempts: roster.entryAttemptSha256, portfolioSecurities: roster.portfolioSecurities,
    forecastOnlySecurities: roster.selected.length - roster.portfolioSecurities,
    status: missingSourceResponses || nullDividendResponses ? "missing-source-responses" : "captured",
    missingSourceResponses, nullDividendResponses, reportSha256, sourceReceiptsSha256: sourceReceiptDigest(source, wantedSources(report)) };
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (!existsSync(join(folder, reportName(reportSha256)))) saveHoldingFile(folder, reportName(reportSha256), report);
  await replay(folder, source, () => roster, calendar, receipt);
  saveHoldingFile(folder, attempt + ".json", receipt);
  return receipt;
}

// A bounded work unit for an ephemeral hosted runner. Existing receipts are
// replayed with their original entry-attempt pins before any new collection.
export async function collectBoundedHoldingMonth(root: string, quarter: string, month: string, series: HoldingSeries,
  options: { readRoster?: RosterReader; fetchSource?: ReturnType<typeof holdingSourceFetcher> } = {}) {
  assert.match(quarter, quarterPattern);
  assert.ok(isDate(month + "-01"));
  assert.ok(series === "public" || series === "product");
  const calendar = readProspectiveCalendar(read(calendarFile));
  const { schedule } = read<{ schedule: { primaryPortfolioHorizonYears: number; returnSensitivityHorizonsYears: number[] } }>(registrationFile);
  const longest = Math.max(schedule.primaryPortfolioHorizonYears, ...schedule.returnSensitivityHorizonsYears);
  const readRoster = options.readRoster ?? rosterReader(root, calendar, quarter, series);
  const roster = await readRoster();
  assert.equal(roster.scope.quarter, quarter);
  const window = holdingSourceMonths(calendar, roster.scope, longest, Date.now()).find((item) => item.month === month);
  assert.ok(window, "The requested holding month is not in the registered completed window.");
  const output = join(root, archiveName);
  const folder = reportFolder(output, quarter, month, series);
  const source = sourceFolder(output, window);
  const attempts = names(folder).filter((name) => name.endsWith(".json") && isDate(name.slice(0, -5)));
  let latest: Receipt | undefined;
  for (const attempt of attempts) {
    const receipt = read<Receipt>(join(folder, attempt));
    assert.ok(receipt.mode === "collect" && receipt.quarter === quarter && receipt.month === month &&
      receipt.from === window.from && receipt.through === window.through);
    await replay(folder, source, readRoster, calendar, receipt);
    latest = receipt;
  }
  if (latest?.status === "captured" && latest.nullDividendResponses !== undefined) return { status: "already-captured" as const, quarter, month, series };
  const checkedAttempts = attempts.filter((name) => read<Receipt>(join(folder, name)).nullDividendResponses !== undefined);
  if (checkedAttempts.length >= maximumHoldingAttempts) return { status: "attempts-exhausted" as const, quarter, month, series };
  const today = exchangeDate(Date.now());
  if (attempts.at(-1)?.slice(0, -5) === today) return { status: "already-attempted-today" as const, quarter, month, series };
  mkdirSync(source, { recursive: true, mode: 0o700 });
  const sourceWindow = holdingSourceWindow(calendar, window.from, window.through);
  const reader = holdingSourceReader(source, sourceWindow.lastClose, options.fetchSource ?? holdingSourceFetcher());
  const report = await buildHoldingSourceReport(roster, sourceWindow, "collect", reader, holdingDividendHistoryBasis);
  const receipt = await archiveReport(folder, source, calendar, roster, month, report, today);
  return { status: "collected" as const, quarter, month, series, receipt };
}
