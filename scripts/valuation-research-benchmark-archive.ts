import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { exchangeDate } from "../src/lib/market-price.ts";
import { reconstructBenchmarkWindows, type BenchmarkInputs } from "./valuation-research-benchmark-track.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";
import { isDate, type ResearchCalendar } from "./valuation-research-time.ts";

const defaultCalendar = "research/valuation/prospective-calendar.json";
export const firstBenchmarkMonth = "2026-12";
const funds = ["IJR", "MDY", "SPY"];
type Pin = { name: string; sha256: string };
type Window = { month: string; from: string; through: string };
type Normalization = Omit<Window, "month"> & { schemaVersion: number; benchmarkInputs: Pin[]; supportingFiles: Pin[] };
type Collection = Omit<Window, "month"> & { schemaVersion: number; sources: Pin[]; startedAt: string; verifiedAt: string; verificationSha256: string };
const decode = <T>(bytes: Buffer) => JSON.parse(bytes.toString("utf8")) as T;
const json = <T>(path: string) => decode<T>(readFileSync(path));

export function completedBenchmarkMonths(calendar: ResearchCalendar, first: string, now: number) {
  assert.match(first, /^\d{4}-(?:0[1-9]|1[0-2])$/);
  assert.ok(isDate(first + "-01"));
  const windows: Window[] = [];
  const currentMonth = exchangeDate(now).slice(0, 7);
  for (let date = new Date(first + "-01T00:00:00Z"); date.toISOString().slice(0, 7) < currentMonth;
    date.setUTCMonth(date.getUTCMonth() + 1)) {
    const year = date.getUTCFullYear(), month = date.getUTCMonth();
    const start = date.toISOString().slice(0, 10);
    const end = new Date(Date.UTC(year, month + 1, 0)).toISOString().slice(0, 10);
    if (start < calendar.from || end > calendar.through) continue;
    const previousEnd = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
    const previousStart = new Date(Date.UTC(year, month - 1, 1)).toISOString().slice(0, 10);
    const previous = previousEnd < calendar.from ? null :
      calendar.sessionsBetween(previousStart < calendar.from ? calendar.from : previousStart, previousEnd).at(-1);
    const sessions = calendar.sessionsBetween(start, end);
    if (sessions.length) windows.push({ month: start.slice(0, 7), from: previous?.date ?? sessions[0].date, through: sessions.at(-1)!.date });
  }
  return windows;
}

export function verifyBenchmarkArchiveWindow(folder: string, calendar: ResearchCalendar, now: number, expected?: Window) {
  const collectionBytes = readFileSync(join(folder, "collection.json"));
  const collection = decode<Collection>(collectionBytes);
  const normalizationBytes = readFileSync(join(folder, "normalization.json"));
  const normalization = decode<Normalization>(normalizationBytes);
  const verification = readFileSync(join(folder, "verification.json"));
  const report = decode<Pick<Normalization, "schemaVersion" | "from" | "through"> &
    { lastClose: string; normalizationReceiptSha256: string; sources: Pin[] }>(verification);
  assert.ok(collection.schemaVersion === 1 && normalization.schemaVersion === 1 && report.schemaVersion === 1);
  assert.equal(sha256(verification), collection.verificationSha256);
  assert.equal(sha256(normalizationBytes), report.normalizationReceiptSha256);
  const { from, through } = collection;
  for (const receipt of [normalization, report, ...(expected ? [expected] : [])]) {
    assert.equal(receipt.from, from);
    assert.equal(receipt.through, through);
  }
  assert.equal(report.lastClose, calendar.session(through).closeAt);
  assert.ok(Date.parse(report.lastClose) <= Date.parse(collection.startedAt) &&
    Date.parse(collection.startedAt) <= Date.parse(collection.verifiedAt) && Date.parse(collection.verifiedAt) <= now,
  "Benchmark collection must follow the last close and precede the evidence observation.");
  assert.deepEqual(report.sources, normalization.supportingFiles);
  const attachments = new Map(normalization.supportingFiles.map(({ name, sha256: digest }) => {
    assert.match(name, /^[\w.-]+$/);
    assert.ok(name !== "." && name !== "..");
    const path = join(folder, name);
    const bytes = readFileSync(path);
    assert.equal(sha256(bytes), digest, name);
    return [digest, path] as const;
  }));
  assert.equal(attachments.size, normalization.supportingFiles.length);
  assert.ok(collection.sources.length >= 8 && new Set(collection.sources.map(({ name }) => name)).size === collection.sources.length);
  assert.ok(collection.sources.every(({ name, sha256 }) =>
    normalization.supportingFiles.some((pin) => pin.name === name && pin.sha256 === sha256)));
  const indicators = normalization.benchmarkInputs.map((pin) => {
    const path = attachments.get(pin.sha256);
    assert.ok(path && basename(path) === pin.name);
    return { pin, input: json<BenchmarkInputs>(path) };
  });
  assert.deepEqual(indicators.map(({ input }) => input.id).sort(), funds);
  const inputDigests = new Set(indicators.map(({ pin }) => pin.sha256));
  for (const { input } of indicators) {
    reconstructBenchmarkWindows([input], calendar, from, through, now,
      new Set([...attachments.keys()].filter((digest) => !inputDigests.has(digest))));
  }
  return { collectionSha256: sha256(collectionBytes), collection, attachments, indicators };
}

function monthlyPlan(archive: string, calendar: ResearchCalendar, start: string, now: number) {
  const windows = completedBenchmarkMonths(calendar, start, now);
  const missing = windows.filter(({ month }) => !existsSync(join(archive, month, "collection.json")));
  const attempts = join(archive, "attempts");
  const today = join(attempts, exchangeDate(now) + ".json");
  const last = new Map<string, string>();
  if (existsSync(attempts)) {
    for (const name of readdirSync(attempts).filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name)).sort()) {
      const previous = json<{ month: string }>(join(attempts, name));
      last.set(previous.month, name);
    }
  }
  missing.sort((left, right) => (last.get(left.month) ?? "").localeCompare(last.get(right.month) ?? "") ||
    left.month.localeCompare(right.month));
  const [year, month] = exchangeDate(now).split("-").map(Number);
  const priorMonthEnd = new Date(Date.UTC(year, month - 1, 0)).toISOString().slice(0, 10);
  const calendarGap = start <= priorMonthEnd.slice(0, 7) && priorMonthEnd > calendar.through;
  return { status: existsSync(today) ? "already-ran-today" : missing.length ? "ready" :
    calendarGap ? "awaiting-published-exchange-calendar" : "waiting-for-completed-benchmark-month",
    today, missing, calendarThrough: calendar.through };
}

export function packageBenchmarkWindow(archive: string, calendar: ResearchCalendar, from: string, through: string,
  output: string, now: number, expectedWindows?: ReadonlyMap<string, Window>) {
  assert.ok(isDate(from) && isDate(through) && from < through);
  calendar.session(from);
  calendar.session(through);
  assert.ok(!existsSync(output), "Use a fresh benchmark evidence directory.");
  const sources = new Map<string, string>();
  const inputs = new Map<string, BenchmarkInputs>();
  const collections = [];
  const months = expectedWindows ? [...expectedWindows.keys()] :
    readdirSync(archive).filter((name) => /^\d{4}-\d{2}$/.test(name)).sort();
  for (const name of months) {
    const folder = join(archive, name);
    const declared = json<Collection>(join(folder, "collection.json"));
    if (declared.through < from || declared.from > through) continue;
    const checked = verifyBenchmarkArchiveWindow(folder, calendar, now, expectedWindows?.get(name));
    for (const [digest, path] of checked.attachments) sources.set(digest, path);
    for (const { pin, input } of checked.indicators) inputs.set(pin.sha256, input);
    collections.push({ month: name, collectionSha256: checked.collectionSha256 });
  }
  if (expectedWindows) assert.equal(collections.length, expectedWindows.size, "A benchmark backup omits its registered window.");
  const originalSources = new Set([...sources.keys()].filter((digest) => !inputs.has(digest)));
  const coverage = funds.map((fund) => reconstructBenchmarkWindows(
    [...inputs.values()].filter(({ id }) => id === fund), calendar, from, through, now, originalSources,
  ).coverage);
  const pin = (digest: string) => ({ name: "benchmark-" + digest, sha256: digest });
  const benchmarkInputs = [...inputs.keys()].sort().map(pin);
  const supportingFiles = [...sources.keys()].sort().map(pin);
  const receipt = { schemaVersion: 1, from, through, collections, coverage, benchmarkInputs, supportingFiles };
  const staged = mkdtempSync(join(dirname(output), ".benchmark-package-"));
  try {
    for (const { name, sha256: digest } of supportingFiles) {
      copyFileSync(sources.get(digest)!, join(staged, name), constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      assert.equal(sha256(readFileSync(join(staged, name))), digest);
    }
    writeFileSync(join(staged, "benchmark-package.json"), encode(receipt));
    assert.ok(!existsSync(output));
    renameSync(staged, output);
  } finally {
    rmSync(staged, { force: true, recursive: true });
  }
  return receipt;
}

function saveAttempt(today: string, report: unknown) {
  mkdirSync(dirname(today), { recursive: true, mode: 0o700 });
  writeFileSync(today, encode(report), { flag: "wx", mode: 0o600 });
}

/** Collect at most one due month using the ordinary verified archive format. */
export function collectBenchmarkMonth(archive: string, calendarFile: string, first = firstBenchmarkMonth) {
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const run = spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
    "scripts/valuation-research-benchmark-archive.ts", "tick", resolve(archive), resolve(calendarFile), first],
  { cwd: repo, encoding: "utf8", env: process.env });
  if (run.error) throw run.error;
  assert.equal(run.status, 0, run.stderr || "Benchmark collection failed.");
  return JSON.parse(run.stdout) as { status: string; month?: string; collectionSha256?: string };
}

if (import.meta.main) {
  const [mode, root, calendarFile = defaultCalendar, firstOrFrom, through, bundle] = process.argv.slice(2);
  assert.ok(root && (mode === "plan" || mode === "tick" || mode === "bundle"),
    "Use <plan|tick> ROOT [CALENDAR] [FIRST_MONTH], or bundle ROOT CALENDAR FROM THROUGH OUTPUT.");
  const archive = resolve(root);
  const calendar = readProspectiveCalendar(json(calendarFile));
  if (mode === "bundle") {
    assert.ok(firstOrFrom && through && bundle);
    console.log(encode(packageBenchmarkWindow(archive, calendar, firstOrFrom, through, resolve(bundle), Date.now())).trimEnd());
  } else {
    const plan = monthlyPlan(archive, calendar, firstOrFrom ?? firstBenchmarkMonth, Date.now());
    if (mode === "plan" || plan.status !== "ready") console.log(JSON.stringify(plan));
    else {
      const window = plan.missing[0];
      mkdirSync(archive, { recursive: true, mode: 0o700 });
      const staging = mkdtempSync(join(archive, ".benchmark-month-"));
      const attempt = { ...window, attemptedAt: new Date().toISOString() };
      try {
        const run = spawnSync(process.env.AMBER_BENCHMARK_PYTHON ?? "python3", [
          "scripts/valuation-research-benchmark-collect.py", window.from, window.through, resolve(calendarFile), staging,
        ], { encoding: "utf8", env: { ...process.env, PATH: dirname(process.execPath) + ":" + (process.env.PATH ?? "") } });
        if (run.error) throw run.error;
        if (run.status !== 0) throw new Error(run.stderr.trim() || `Benchmark collector exited with ${run.status ?? run.signal}.`);
        const delivered = realpathSync(decode<{ archive: string }>(Buffer.from(run.stdout)).archive);
        assert.equal(dirname(delivered), realpathSync(staging));
        const verified = verifyBenchmarkArchiveWindow(delivered, calendar, Date.now(), window);
        const published = join(archive, window.month);
        assert.ok(!existsSync(published), "The benchmark month is already archived.");
        renameSync(delivered, published);
        const receipt = { ...attempt, status: "archived", collectionSha256: verified.collectionSha256 };
        saveAttempt(plan.today, receipt);
        console.log(JSON.stringify(receipt));
      } catch (error) {
        if (!existsSync(plan.today)) saveAttempt(plan.today, { ...attempt, status: "failed", error: (error as Error).message });
        throw error;
      } finally {
        rmSync(staging, { force: true, recursive: true });
      }
    }
  }
}
