import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exchangeDate } from "../src/lib/market-price.ts";
import { listCapturedQuarters } from "./valuation-research-archive-store.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { prepareHostedHoldingMonth } from "./valuation-research-hosted-holding-worker.ts";
import { listHostedHoldingAttempts, listHostedMarketBackups, withHostedMarketMonthLock, verifyHostedMarketBackupAccess,
  type HostedHoldingAttempt } from "./valuation-research-monthly-backup-store.ts";
import { prospectiveQuarter, readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";
import { holdingSourceMonths, maximumHoldingAttempts, type HoldingSeries } from "./valuation-research-holding-collection.ts";
import { listHostedPublicCaptureQuarters, publicCaptureHead } from "./valuation-research-public-capture-store.ts";

const read = <T>(path: string) => JSON.parse(readFileSync(path, "utf8")) as T;
type Operations = {
  head?: typeof publicCaptureHead;
  productEntries?: typeof listCapturedQuarters;
  list?: typeof listHostedMarketBackups;
  prepare?: typeof prepareHostedHoldingMonth;
  lock?: typeof withHostedMarketMonthLock;
  publicQuarters?: typeof listHostedPublicCaptureQuarters;
  attempts?: typeof listHostedHoldingAttempts;
};

function holdingSchedule() {
  const calendar = readProspectiveCalendar(read("research/valuation/prospective-calendar.json"));
  const { schedule } = read<{ schedule: { primaryPortfolioHorizonYears: number; returnSensitivityHorizonsYears: number[] } }>(
    "research/valuation/prospective-registration.json");
  const longest = Math.max(schedule.primaryPortfolioHorizonYears, ...schedule.returnSensitivityHorizonsYears);
  return { calendar, longest };
}

export async function hostedHoldingReadiness(quarter: string, month: string, operations: Operations = {}) {
  assert.match(quarter, /^\d{4}q[1-4]$/);
  assert.ok(quarter >= "2026q4", "The registered holding series starts in 2026q4.");
  assert.match(month, /^\d{4}-(0[1-9]|1[0-2])$/);
  const { calendar, longest } = holdingSchedule();
  const cohort = prospectiveQuarter(calendar, quarter);
  const window = holdingSourceMonths(calendar, cohort, longest, Date.now()).find((candidate) => candidate.month === month);
  if (!window) return { status: "outside-completed-registered-window" as const, quarter, month };
  const [head, products, revisions] = await Promise.all([
    (operations.head ?? publicCaptureHead)(quarter),
    (operations.productEntries ?? listCapturedQuarters)("entry"),
    (operations.list ?? listHostedMarketBackups)("registered", month),
  ]);
  const inputs = { public: head?.kind === "entry", product: products.includes(quarter) };
  return { status: inputs.public || inputs.product ? "ready" as const : "awaiting-entry-evidence" as const,
    quarter, month, window, inputs, revisions: revisions.length };
}

export async function dispatchHostedHoldingMonth(quarter: string, month: string, operations: Operations = {}) {
  const readiness = await hostedHoldingReadiness(quarter, month, operations);
  if (readiness.status !== "ready") return readiness;
  const locked = await (operations.lock ?? withHostedMarketMonthLock)(month, async (save) => {
    const scratch = mkdtempSync(join(tmpdir(), "amber-hosted-holding-month-"));
    try {
      const result = await (operations.prepare ?? prepareHostedHoldingMonth)(join(scratch, "workspace"),
        join(scratch, "staging"), quarter, month);
      assert.equal(result.quarter, quarter);
      assert.equal(result.month, month);
      assert.ok(result.staged.length <= 1, "Expected at most one staged monthly backup.");
      const published = [];
      for (const backup of result.staged) {
        assert.equal(backup.month, month);
        const bytes = readFileSync(backup.file);
        assert.equal(sha256(bytes), backup.sha256, "The staged monthly backup changed.");
        published.push(await save("registered", bytes));
      }
      return { status: "processed" as const, quarter, month, results: result.results, published };
    } finally { rmSync(scratch, { recursive: true, force: true }); }
  });
  return locked.acquired ? locked.result : { status: "monthly-writer-running" as const, quarter, month };
}

export async function planHostedHoldingSchedule(operations: Operations = {}) {
  const now = Date.now();
  const today = exchangeDate(now);
  const { calendar, longest } = holdingSchedule();
  const [publicQuarters, productQuarters, attempts] = await Promise.all([
    (operations.publicQuarters ?? listHostedPublicCaptureQuarters)("entry"),
    (operations.productEntries ?? listCapturedQuarters)("entry"),
    (operations.attempts ?? listHostedHoldingAttempts)(),
  ]);
  const history = new Map<string, HostedHoldingAttempt[]>();
  for (const attempt of attempts) {
    const key = `${attempt.quarter}/${attempt.month}/${attempt.series}`;
    const prior = history.get(key) ?? [];
    prior.push(attempt);
    history.set(key, prior);
  }
  const due = new Map<string, { quarter: string; month: string; lastAttempt: string; series: HoldingSeries[] }>();
  for (const [series, quarters] of [["public", publicQuarters], ["product", productQuarters]] as const) {
    for (const quarter of quarters) {
      if (quarter < "2026q4") continue;
      for (const { month } of holdingSourceMonths(calendar, prospectiveQuarter(calendar, quarter), longest, now)) {
        const prior = history.get(`${quarter}/${month}/${series}`) ?? [];
        const checked = prior.filter((attempt) => attempt.dividendRowsChecked);
        if (checked.length >= maximumHoldingAttempts || checked.some((attempt) => attempt.status === "captured")) continue;
        const lastAttempt = prior.map((attempt) => attempt.day).sort().at(-1) ?? "";
        if (lastAttempt >= today) continue;
        const key = `${quarter}/${month}`;
        const task = due.get(key) ?? { quarter, month, lastAttempt, series: [] };
        if (lastAttempt < task.lastAttempt) task.lastAttempt = lastAttempt;
        task.series.push(series);
        due.set(key, task);
      }
    }
  }
  const tasks = [...due.values()].sort((a, b) => a.lastAttempt.localeCompare(b.lastAttempt) ||
    a.month.localeCompare(b.month) || a.quarter.localeCompare(b.quarter));
  return { status: tasks.length ? "ready" : "waiting-for-holding-window", today, tasks };
}

async function dispatchNextHostedHoldingMonth(operations: Operations = {}) {
  const { today, tasks } = await planHostedHoldingSchedule(operations);
  for (const { quarter, month } of tasks) {
    const result = await dispatchHostedHoldingMonth(quarter, month, operations);
    if (result.status === "processed" && result.published.length) return result;
  }
  return { status: "waiting-for-holding-window", today, dueWithoutNewEvidence: tasks.length };
}

if (import.meta.main) {
  const [command, quarter, month, ...extra] = process.argv.slice(2);
  assert.ok(!extra.length && (((command === "plan" || command === "run") && quarter && month) ||
    ((command === "verify" || command === "tick") && !quarter && !month)),
    "Use verify, tick, or <plan|run> QUARTER MONTH for a completed registered holding month.");
  try {
    if (command === "verify") await verifyHostedMarketBackupAccess();
    const result = command === "verify" ? await planHostedHoldingSchedule() :
      command === "tick" ? await dispatchNextHostedHoldingMonth() :
      command === "plan" ? await hostedHoldingReadiness(quarter!, month!) : await dispatchHostedHoldingMonth(quarter!, month!);
    console.log(JSON.stringify(result));
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    console.error(typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? `Hosted holding operation failed (SQLSTATE ${code}).` :
      error instanceof Error ? error.message : "Hosted holding operation failed.");
    process.exitCode = 1;
  }
}
