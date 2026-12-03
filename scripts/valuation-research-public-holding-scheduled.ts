import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { exchangeDate } from "../src/lib/market-price.ts";
import { listCapturedQuarters } from "./valuation-research-archive-store.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import {
  archiveName, archiveReport, calendarFile, firstQuarter, holdingSourceMonths, maximumHoldingAttempts, names,
  publicHoldingCohortPath, quarterPattern, read, recurringPrefix, registrationFile, replay, reportFolder,
  reportName, reportQuarterFolder, rosterReader, sourceFolder, type HoldingSeries, type Month, type Receipt, type RosterReader,
} from "./valuation-research-holding-collection.ts";
import { monthlyDividendReviewPath, readMonthlyDividendEvidence, runMonthlyDividendReview } from "./valuation-research-monthly-dividends.ts";
import { prospectiveQuarter, readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";
import { readArchivedHoldingFiles } from "./valuation-research-public-holding-files.ts";
import {
  buildHoldingSourceReport, holdingDividendHistoryBasis, holdingSourceFetcher, holdingSourceReader,
  holdingSourceWindow, readHoldingSourceRoster, saveHoldingFile,
} from "./valuation-research-public-holding-sources.ts";
import { publicShadowQuarterRegistrationFile } from "./valuation-research-public-shadow-registration.ts";
import { isDate, type ResearchCalendar } from "./valuation-research-time.ts";

export {
  holdingSourceMonths, publicHoldingCohortPath,
} from "./valuation-research-holding-collection.ts";

type Task = Month & { quarter: string; directory: string; lastAttempt: string; attempts: number };

function entryAvailable(folder: string) {
  const path = join(folder, "entry", "price-attempts");
  return names(path).some((name) => existsSync(join(path, name, "steps", "entries", "entry-intake.json")));
}

async function plan(root: string, output: string, calendar: ResearchCalendar, longestYears: number, now: number, series: HoldingSeries) {
  const today = exchangeDate(now);
  const productEntries = series === "product" ? new Set(await listCapturedQuarters("entry")) : null;
  const candidates = productEntries ? [...productEntries] : names(root).filter((name) => name.startsWith(recurringPrefix))
    .map((name) => name.slice(recurringPrefix.length));
  const quarters = [firstQuarter, ...candidates.filter((name) => quarterPattern.test(name) && name > firstQuarter)];
  const tasks: Task[] = [];
  const readiness = [];
  for (const quarter of quarters) {
    const folder = publicHoldingCohortPath(root, quarter);
    if (!(productEntries ? productEntries.has(quarter) : entryAvailable(folder))) {
      readiness.push({ quarter, status: "awaiting-entry-evidence" });
      continue;
    }
    if (!productEntries && quarter !== firstQuarter) assert.ok(existsSync(join(folder, publicShadowQuarterRegistrationFile)));
    const scope = productEntries ? prospectiveQuarter(calendar, quarter) : readHoldingSourceRoster(folder, calendar).scope;
    assert.equal("id" in scope ? scope.id : scope.quarter, quarter);
    const windows = holdingSourceMonths(calendar, scope, longestYears, now);
    const history = { captured: 0, gaps: 0, pending: 0 };
    for (const window of windows) {
      const directory = reportFolder(output, quarter, window.month, series);
      const files = names(directory);
      const previous = files.filter((name) => isDate(name.slice(0, -5)) && name.endsWith(".json"));
      const latest = previous.length ? read<Receipt>(join(directory, previous.at(-1)!)) : null;
      const lastFailure = files.filter((name) => name.endsWith(".failed.json") && isDate(name.slice(0, 10))).at(-1)?.slice(0, 10) ?? "";
      const lastAttempt = [previous.at(-1)?.slice(0, 10) ?? "", lastFailure].sort().at(-1)!;
      if (latest) {
        assert.ok(latest.quarter === quarter && latest.month === window.month && latest.mode === "collect" &&
          latest.from === window.from && latest.through === window.through);
        assert.ok(existsSync(join(directory, reportName(latest.reportSha256))));
      }
      if (latest?.status === "captured") history.captured++;
      else if (previous.length >= maximumHoldingAttempts) history.gaps++;
      else {
        history.pending++;
        if (lastAttempt < today) tasks.push({ ...window, quarter, directory, lastAttempt, attempts: previous.length });
      }
    }
    readiness.push({ quarter, status: windows.length ? "tracking" : "waiting-for-completed-holding-month", ...history });
  }
  tasks.sort((a, b) => a.lastAttempt.localeCompare(b.lastAttempt) || a.month.localeCompare(b.month) || a.quarter.localeCompare(b.quarter));
  return { today, readiness, tasks };
}

async function readWindow(folder: string, source: string, readRoster: RosterReader, calendar: ResearchCalendar,
  receiptBytes: Buffer, expected: { mode: Receipt["mode"]; quarter?: string; month?: string }) {
  const receipt = JSON.parse(receiptBytes.toString("utf8")) as Receipt;
  assert.equal(receipt.mode, expected.mode);
  if (expected.quarter) assert.equal(receipt.quarter, expected.quarter);
  if (expected.month) assert.equal(receipt.month, expected.month);
  const report = await replay(folder, source, readRoster, calendar, receipt);
  return { receipt, receiptSha256: sha256(receiptBytes), report };
}

export async function readPublicHoldingRehearsal(roster: string, sources: string, reports: string, calendar: ResearchCalendar) {
  const receipt = readFileSync(join(reports, "rehearsal.json"));
  return readWindow(reports, sources, (attempts) => readHoldingSourceRoster(roster, calendar, attempts, true),
    calendar, receipt, { mode: "rehearse" });
}

export async function readPublicHoldingWindows(root: string, quarter: string, calendar: ResearchCalendar,
  from: string, through: string, observedBy: number, series: HoldingSeries = "public") {
  const output = join(root, archiveName);
  const readRoster = rosterReader(root, calendar, quarter, series);
  const roster = await readRoster();
  assert.equal(roster.scope.quarter, quarter);
  const windows = [];
  const firstMonth = from.slice(0, 7), lastMonth = through.slice(0, 7);
  for (const month of names(reportQuarterFolder(output, quarter, series))) {
    if (!isDate(month + "-01") || month < firstMonth || month > lastMonth) continue;
    const directory = reportFolder(output, quarter, month, series);
    const attempts = names(directory).filter((name) => name.endsWith(".json") && isDate(name.slice(0, -5))).reverse();
    for (const attempt of attempts) {
      const bytes = readFileSync(join(directory, attempt));
      const receipt = JSON.parse(bytes.toString("utf8")) as Receipt;
      const observed = Date.parse(receipt.observedAt);
      assert.ok(Number.isFinite(observed));
      if (observed > observedBy) continue;
      assert.equal(receipt.decisionSha256, roster.decisionSha256);
      const window = await readWindow(directory, sourceFolder(output, receipt), readRoster, calendar, bytes,
        { mode: "collect", quarter, month });
      const holdingReceiptTime = (digest: string) => {
        if (digest === window.receiptSha256) return observed;
        for (const prior of attempts) {
          const raw = readFileSync(join(directory, prior));
          if (sha256(raw) !== digest) continue;
          const recorded = JSON.parse(raw.toString("utf8")) as Receipt;
          const time = Date.parse(recorded.observedAt);
          assert.ok(recorded.mode === "collect" && recorded.quarter === quarter && recorded.month === month &&
            recorded.reportSha256 === receipt.reportSha256 && recorded.sourceReceiptsSha256 === receipt.sourceReceiptsSha256 &&
            recorded.entrySha256 === receipt.entrySha256 && time <= observed);
          return time;
        }
        return undefined;
      };
      const dividendEvidence = readMonthlyDividendEvidence(output, { series, quarter, month,
        reportSha256: receipt.reportSha256, holdingReceiptSha256: window.receiptSha256 }, observedBy, holdingReceiptTime);
      windows.push({ ...window, ...(dividendEvidence ? { dividendEvidence } : {}) });
      break;
    }
  }
  return { roster, windows };
}

function dividendReport(output: string, folder: string, series: HoldingSeries, quarter: string, month: string, date: string) {
  assert.ok(isDate(date));
  const receiptBytes = readFileSync(join(folder, date + ".json"));
  const receipt = JSON.parse(receiptBytes.toString("utf8")) as Receipt;
  assert.ok(receipt.mode === "collect" && receipt.quarter === quarter && receipt.month === month);
  const source = sourceFolder(output, receipt);
  return { receipt, folder, input: { report: join(folder, reportName(receipt.reportSha256)), sources: source,
    reportSha256: receipt.reportSha256, holdingReceiptSha256: sha256(receiptBytes), series, quarter, month } };
}

function nextDividendReview(output: string, now: number) {
  const pending = [];
  for (const series of ["public", "product"] as const) {
    const reports = join(output, series === "public" ? "reports" : "product-reports");
    for (const quarter of names(reports).filter((id) => quarterPattern.test(id))) {
      for (const month of names(join(reports, quarter)).filter((id) => isDate(id + "-01"))) {
        const folder = reportFolder(output, quarter, month, series);
        const latest = names(folder).filter((name) => name.endsWith(".json") && isDate(name.slice(0, -5))).at(-1);
        if (!latest) continue;
        const task = dividendReport(output, folder, series, quarter, month, latest.slice(0, -5));
        assert.ok(Date.parse(task.receipt.observedAt) <= now);
        const path = monthlyDividendReviewPath(output, task.input);
        if (existsSync(join(path, "receipt.json"))) continue;
        const attempts = names(path + ".attempts").filter((name) => name.endsWith(".failed.json") && isDate(name.slice(0, -12)));
        if (attempts.length >= maximumHoldingAttempts || attempts.includes(exchangeDate(now) + ".failed.json")) continue;
        pending.push({ ...task, attempts: attempts.length });
      }
    }
  }
  return pending.sort((a, b) => a.attempts - b.attempts || a.input.month.localeCompare(b.input.month) ||
    a.input.quarter.localeCompare(b.input.quarter))[0];
}

function collectDueDividends(output: string, now: number) {
  const task = nextDividendReview(output, now);
  if (!task) return;
  const { receipt, folder, input } = task;
  const attempts = monthlyDividendReviewPath(output, input) + ".attempts";
  try {
    readArchivedHoldingFiles(folder, input.sources, receipt);
    console.log(JSON.stringify(runMonthlyDividendReview(output, input, "collect")));
  } catch (error) {
    const notice = { status: "dividend-evidence-collection-failed", quarter: input.quarter, month: input.month,
      reportSha256: input.reportSha256, message: error instanceof Error ? error.message.slice(0, 1000) : String(error) };
    mkdirSync(attempts, { recursive: true, mode: 0o700 });
    saveHoldingFile(attempts, exchangeDate(now) + ".failed.json", notice);
    console.error(JSON.stringify(notice));
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  const [command, path, first, second, third] = process.argv.slice(2);
  const series: HoldingSeries = command?.startsWith("product-") ? "product" : "public";
  const mode = command?.replace(/^product-/, "");
  assert.ok(path && (mode === "tick" || mode === "plan" || mode === "replay" || mode === "dividend-review" ||
    mode === "dividend-replay" || (mode === "rehearse" && series === "public")),
    "Use <plan|tick> PRIVATE_RESEARCH_ROOT, <replay|dividend-review|dividend-replay> ROOT QUARTER MONTH DATE, or rehearse FROZEN_ROSTER SOURCES OUTPUT [--collect]. Prefix with product- for Amber's product cohorts.");
  const root = resolve(path);
  const calendar = readProspectiveCalendar(read(calendarFile));
  const output = join(root, archiveName);
  if (mode === "rehearse") {
    assert.ok(first && second && (!third || third === "--collect"));
    const { mode, from, through } = read<{ mode: string; from: string; through: string }>(join(first, "window.json"));
    assert.equal(mode, "rehearse");
    const prior = join(second, "rehearsal.json");
    if (existsSync(prior)) {
      assert.ok(!third, "Use a fresh output directory for new source collection.");
      const receipt = read<Receipt>(prior);
      assert.ok(receipt.mode === "rehearse" && receipt.from === from && receipt.through === through);
      const report = await replay(second, first, (attempts) => readHoldingSourceRoster(root, calendar, attempts, true), calendar, receipt);
      console.log(JSON.stringify({ status: "verified-rehearsal", receipt, counts: report.counts }));
    } else {
      const roster = readHoldingSourceRoster(root, calendar, undefined, true);
      const window = holdingSourceWindow(calendar, from, through);
      const reader = holdingSourceReader(first, window.lastClose, third === "--collect" ? holdingSourceFetcher() : undefined);
      const report = await buildHoldingSourceReport(roster, window, "rehearse", reader, holdingDividendHistoryBasis);
      const receipt = await archiveReport(second, first, calendar, roster, from.slice(0, 7), report, "rehearsal");
      console.log(JSON.stringify({ status: "rehearsed", receipt, counts: report.counts }));
    }
  } else if (mode === "replay") {
    assert.ok(first && second && isDate(third));
    const folder = reportFolder(output, first, second, series);
    const receipt = read<Receipt>(join(folder, third + ".json"));
    assert.ok(receipt.mode === "collect" && receipt.quarter === first && receipt.month === second);
    const report = await replay(folder, sourceFolder(output, receipt), rosterReader(root, calendar, first, series), calendar, receipt);
    console.log(JSON.stringify({ status: "verified", receipt, counts: report.counts }));
  } else if (mode === "dividend-review" || mode === "dividend-replay") {
    assert.ok(first && second && isDate(third));
    const folder = reportFolder(output, first, second, series);
    const { receipt, input } = dividendReport(output, folder, series, first, second, third);
    readArchivedHoldingFiles(folder, input.sources, receipt);
    console.log(JSON.stringify(runMonthlyDividendReview(output, input, mode === "dividend-replay" ? "replay" : "collect")));
  } else {
    const { schedule } = read<{ schedule: { primaryPortfolioHorizonYears: number; returnSensitivityHorizonsYears: number[] } }>(registrationFile);
    const longest = Math.max(schedule.primaryPortfolioHorizonYears, ...schedule.returnSensitivityHorizonsYears);
    const next = await plan(root, output, calendar, longest, Date.now(), series);
    if (mode === "plan" || !next.tasks.length) console.log(JSON.stringify({ status: next.tasks.length ? "ready" : "waiting-for-holding-window",
      ...(series === "product" ? { series } : {}), ...next }));
    else {
      const fetchSource = holdingSourceFetcher();
      const readers = new Map<string, ReturnType<typeof holdingSourceReader>>();
      const oneMonth = next.tasks.filter(({ month }) => month === next.tasks[0].month);
      for (const task of oneMonth) {
        try {
          const source = sourceFolder(output, task);
          mkdirSync(source, { recursive: true, mode: 0o700 });
          const roster = await rosterReader(root, calendar, task.quarter, series)();
          assert.equal(roster.scope.quarter, task.quarter);
          const window = holdingSourceWindow(calendar, task.from, task.through);
          const reader = readers.get(source) ?? holdingSourceReader(source, window.lastClose, fetchSource);
          readers.set(source, reader);
          const report = await buildHoldingSourceReport(roster, window, "collect", reader, holdingDividendHistoryBasis);
          const receipt = await archiveReport(task.directory, source, calendar, roster, task.month, report, next.today);
          console.log(JSON.stringify({ ...receipt, attempt: task.attempts + 1, counts: report.counts }));
        } catch (error) {
          const notice = { status: "failed", quarter: task.quarter, month: task.month, attemptedAt: new Date(Date.now()).toISOString(),
            error: error instanceof Error ? error.message : String(error) };
          mkdirSync(task.directory, { recursive: true, mode: 0o700 });
          saveHoldingFile(task.directory, next.today + ".failed.json", notice);
          console.error(JSON.stringify(notice));
          process.exitCode = 1;
        }
      }
    }
    if (mode === "tick" && series === "public") collectDueDividends(output, Date.now());
  }
}
