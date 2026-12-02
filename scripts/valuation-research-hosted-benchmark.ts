import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  collectBenchmarkMonth, completedBenchmarkMonths, firstBenchmarkMonth, verifyBenchmarkArchiveWindow,
} from "./valuation-research-benchmark-archive.ts";
import { packageHostedBenchmarkWindow } from "./valuation-research-hosted-benchmark-window.ts";
import { syncMarketBackups } from "./valuation-research-market-backup.ts";
import {
  listHostedMarketBackups, verifyHostedMarketBackupAccess, withHostedMarketMonthLock,
} from "./valuation-research-monthly-backup-store.ts";
import { readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";

const calendarFile = "research/valuation/prospective-calendar.json";
const benchmarkDirectory = "prospective-benchmark-monthly";

const [command, month, folder, output, ...extra] = process.argv.slice(2);
assert.ok(!extra.length && ((command === "plan" || command === "verify") && !month ||
  (command === "collect" || command === "publish") && month && folder && !output ||
  command === "bundle" && month && folder && output),
  "Use plan, verify, collect MONTH WORKSPACE, publish MONTH WORKSPACE, or bundle FROM THROUGH NEW_DIRECTORY.");
const calendar = readProspectiveCalendar(JSON.parse(readFileSync(calendarFile, "utf8")));
const now = Date.now();
const windows = completedBenchmarkMonths(calendar, firstBenchmarkMonth, now);

try {
  if (command === "bundle") {
    console.log(JSON.stringify(await packageHostedBenchmarkWindow(calendar, month, folder, output, now)));
  } else if (command === "plan" || command === "verify") {
    if (command === "verify") await verifyHostedMarketBackupAccess();
    const archived = windows.length ? await listHostedMarketBackups("registered") : [];
    const benchmarks = new Set(archived.filter((backup) => backup.benchmark).map((backup) => backup.month));
    const due = windows.find((window) => !benchmarks.has(window.month));
    console.log(JSON.stringify({ status: command === "verify" ? "ready" : due ? "due" : "waiting-for-completed-month", next: due ?? null }));
  } else {
    const window = windows.find((candidate) => candidate.month === month);
    assert.ok(window, "Benchmark collection requires a completed month from the registered calendar.");
    const root = resolve(folder);
    const archive = join(root, benchmarkDirectory);
    const target = join(archive, window.month);
    if (command === "collect") {
      const result = collectBenchmarkMonth(archive, calendarFile, window.month);
      verifyBenchmarkArchiveWindow(target, calendar, Date.now(), window);
      console.log(JSON.stringify(result));
    } else {
      verifyBenchmarkArchiveWindow(target, calendar, Date.now(), window);
      const staging = mkdtempSync(join(tmpdir(), "amber-hosted-benchmark-"));
      try {
        const { staged } = syncMarketBackups(root, staging);
        assert.equal(staged.length, 1, "Publish one verified benchmark month per hosted run.");
        const [backup] = staged;
        assert.ok(backup.month === month && backup.benchmark);
        const bytes = readFileSync(backup.file);
        const locked = await withHostedMarketMonthLock(window.month, (save) => save("registered", bytes));
        console.log(JSON.stringify(locked.acquired ? { month, ...locked.result } : { month, status: "monthly-writer-running" }));
      } finally {
        rmSync(staging, { recursive: true, force: true });
      }
    }
  }
} catch (error) {
  const code = (error as { code?: unknown })?.code;
  console.error(typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)
    ? `Hosted benchmark archive operation failed (SQLSTATE ${code}).`
    : error instanceof Error ? error.message : "Hosted benchmark archive operation failed.");
  process.exitCode = 1;
}
