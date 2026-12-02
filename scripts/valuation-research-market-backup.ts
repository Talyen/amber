import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { exchangeDate } from "../src/lib/market-price.ts";
import { verifyBenchmarkArchiveWindow } from "./valuation-research-benchmark-archive.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";
import { readArchivedHoldingFiles } from "./valuation-research-public-holding-files.ts";
import { isDate } from "./valuation-research-time.ts";

const holdingRoot = "prospective-market-holding-monthly";
const benchmarkRoot = "prospective-benchmark-monthly";
const regCalendar = "research/valuation/prospective-calendar.json";
const monthPattern = /^\d{4}-(?:0[1-9]|1[0-2])$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const digest = /^[a-f0-9]{64}$/;
const holdingMember = /^prospective-market-holding-monthly\/(?:sources\/\d{4}-\d{2}-\d{2}_\d{4}-\d{2}-\d{2}\/(?:chart|dividends)-[A-Z0-9]+(?:[.-][A-Z0-9]+)?(?:\.R[a-f0-9]{64})?\.json|(?:reports|product-reports)\/\d{4}q[1-4]\/\d{4}-\d{2}\/(?:\d{4}-\d{2}-\d{2}|rehearsal|report-[a-f0-9]{64})\.json)$/;
const benchmarkMember = /^prospective-benchmark-monthly\/\d{4}-\d{2}\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
type Receipt = Parameters<typeof readArchivedHoldingFiles>[2] & {
  status: "captured" | "missing-source-responses"; missingSourceResponses: number; nullDividendResponses?: number;
};
type Kind = "registered" | "rehearsal";
type Selection = { month: string; holdings: string[]; benchmark?: string };
type Member = { sha256: string; data: string };
type Payload = { schemaVersion: 1; kind: Kind; month: string; selectionSha256: string; members: Record<string, Member> };
const list = (path: string) => existsSync(path) ? readdirSync(path).sort() : [];
const parse = <T>(bytes: Buffer) => JSON.parse(bytes.toString("utf8")) as T;

export type MarketHoldingAttempt = {
  series: "public" | "product"; quarter: string; day: string; sha256: string;
  status: "captured" | "missing-source-responses";
  dividendRowsChecked?: true;
};

function holdingAttempts(selection: Selection, members: Map<string, Buffer>, kind: Kind): MarketHoldingAttempt[] {
  if (kind !== "registered") return [];
  return selection.holdings.map((name) => {
    const bytes = members.get(name)!;
    const receipt = parse<Receipt>(bytes);
    const day = basename(name, ".json");
    const observedAt = Date.parse(receipt.observedAt);
    assert.ok(isDate(day) && day <= exchangeDate(observedAt), "A holding attempt cannot follow its receipt.");
    assert.ok(receipt.status === "captured" || receipt.status === "missing-source-responses", "Invalid holding attempt status.");
    assert.ok(Number.isSafeInteger(receipt.missingSourceResponses) && receipt.missingSourceResponses >= 0);
    if (receipt.nullDividendResponses !== undefined) assert.ok(Number.isSafeInteger(receipt.nullDividendResponses) && receipt.nullDividendResponses >= 0);
    assert.equal(receipt.status === "captured", receipt.missingSourceResponses === 0 && !receipt.nullDividendResponses);
    return { series: name.startsWith(`${holdingRoot}/product-reports/`) ? "product" : "public",
      quarter: receipt.quarter, day, sha256: sha256(bytes), status: receipt.status,
      ...(receipt.nullDividendResponses !== undefined ? { dividendRowsChecked: true as const } : {}) };
  });
}

function selections(root: string, kind: Kind) {
  const months = new Map<string, Selection>();
  for (const series of ["reports", "product-reports"]) {
    const base = join(holdingRoot, series);
    for (const quarter of list(join(root, base)).filter((name) => /^\d{4}q[1-4]$/.test(name))) {
      for (const month of list(join(root, base, quarter)).filter((name) => monthPattern.test(name))) {
        const folder = join(base, quarter, month);
        const receipts = list(join(root, folder)).filter((name) => kind === "registered"
          ? name.endsWith(".json") && datePattern.test(name.slice(0, -5)) : name === "rehearsal.json");
        if (!receipts.length) continue;
        const selected = months.get(month) ?? { month, holdings: [] };
        selected.holdings.push(...receipts.map((name) => join(folder, name)));
        months.set(month, selected);
      }
    }
  }
  for (const month of list(join(root, benchmarkRoot)).filter((name) => monthPattern.test(name))) {
    const folder = join(benchmarkRoot, month);
    if (!existsSync(join(root, folder, "collection.json"))) continue;
    const selected = months.get(month) ?? { month, holdings: [] };
    selected.benchmark = folder;
    months.set(month, selected);
  }
  return [...months.values()].sort((a, b) => a.month.localeCompare(b.month));
}

function selectionHash(root: string, calendar: Buffer, { holdings, benchmark }: Selection) {
  const receipts = benchmark ? [...holdings, join(benchmark, "collection.json")] : holdings;
  return sha256(encode([[regCalendar, sha256(calendar)], ...receipts.map((name) => [name, sha256(readFileSync(join(root, name)))])]));
}

function verifiedMembers(root: string, calendarBytes: Buffer, selection: Selection, kind: Kind) {
  const calendar = readProspectiveCalendar(parse<Parameters<typeof readProspectiveCalendar>[0]>(calendarBytes));
  const names = new Set<string>();
  const now = Date.now();
  for (const name of selection.holdings) {
    const receipt = parse<Receipt>(readFileSync(join(root, name)));
    const folder = dirname(name);
    assert.equal(receipt.schemaVersion, 1);
    assert.equal(receipt.mode, kind === "registered" ? "collect" : "rehearse");
    assert.equal(receipt.quarter, basename(dirname(folder)));
    assert.equal(receipt.month, selection.month);
    assert.ok(isDate(receipt.from) && isDate(receipt.through) && receipt.from <= receipt.through &&
      receipt.from.startsWith(selection.month) && receipt.through.startsWith(selection.month));
    const last = calendar.sessionsBetween(receipt.from, receipt.through).at(-1);
    assert.ok(last && Date.parse(last.closeAt) <= Date.parse(receipt.observedAt) && Date.parse(receipt.observedAt) <= now);
    const sources = join(holdingRoot, "sources", `${receipt.from}_${receipt.through}`);
    const { reportFile, wanted, missingSourceResponses, nullDividendResponses } = readArchivedHoldingFiles(join(root, folder), join(root, sources), receipt);
    if (kind === "registered") assert.equal(missingSourceResponses, receipt.missingSourceResponses);
    if (receipt.nullDividendResponses !== undefined) assert.equal(nullDividendResponses, receipt.nullDividendResponses);
    names.add(name);
    names.add(join(folder, reportFile));
    for (const source of wanted.keys()) names.add(join(sources, source));
  }
  if (selection.benchmark) {
    const folder = selection.benchmark;
    const checked = verifyBenchmarkArchiveWindow(join(root, folder), calendar, now);
    assert.ok(checked.collection.through.startsWith(selection.month));
    for (const file of checked.attachments.values()) names.add(join(folder, basename(file)));
    for (const name of ["collection.json", "normalization.json", "verification.json"]) names.add(join(folder, name));
  }
  const members = new Map([[regCalendar, calendarBytes]]);
  for (const name of [...names].sort()) {
    assert.ok(holdingMember.test(name) || benchmarkMember.test(name), name);
    members.set(name, readFileSync(join(root, name)));
  }
  return members;
}

export function syncMarketBackups(root: string, destination: string, kind: Kind = "registered", calendarFile = regCalendar) {
  const selectedMonths = selections(root, kind);
  if (!selectedMonths.length) {
    return { status: "waiting-for-market-evidence", staged: [], alreadyStaged: 0 };
  }
  assert.ok(statSync(destination).isDirectory(), "Use the existing private research backup directory.");
  const calendar = readFileSync(calendarFile);
  const published = new Set(list(destination));
  const staged = [];
  let alreadyStaged = 0;
  for (const selection of selectedMonths) {
    const { month } = selection;
    const selectionSha256 = selectionHash(root, calendar, selection);
    const prefix = `amber-market-evidence-${kind}-${month}-${selectionSha256}-`;
    if ([...published].some((name) => name.startsWith(prefix) && digest.test(name.slice(prefix.length, -8)) && name.endsWith(".json.gz"))) {
      alreadyStaged++;
      continue;
    }
    const members = verifiedMembers(root, calendar, selection, kind);
    assert.equal(selectionSha256, selectionHash(root, calendar, selection), "Market receipts changed while packaging.");
    const payload: Payload = { schemaVersion: 1, kind, month, selectionSha256,
      members: Object.fromEntries([...members].map(([name, bytes]) => [name, { sha256: sha256(bytes), data: bytes.toString("base64") }])) };
    const bytes = gzipSync(encode(payload));
    const hash = sha256(bytes);
    const file = join(destination, prefix + hash + ".json.gz");
    const staging = mkdtempSync(join(destination, ".amber-market-"));
    try {
      const pending = join(staging, "payload");
      writeFileSync(pending, bytes, { flag: "wx", mode: 0o600 });
      renameSync(pending, file);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
    staged.push({ month, file, sha256: hash, bytes: bytes.length, members: members.size, holdingReceipts: selection.holdings.length,
      benchmark: Boolean(selection.benchmark) });
  }
  return { status: staged.length ? "staged-for-sync" : "already-staged", staged, alreadyStaged };
}

export function restoreMarketBackup(file: string, target: string, expected: string) {
  const bytes = readFileSync(file);
  assert.match(expected, digest);
  assert.equal(sha256(bytes), expected, "The market backup changed after publication.");
  assert.ok(!existsSync(target), "Restore into a new directory.");
  const payload = parse<Payload>(gunzipSync(bytes));
  const { month, kind, selectionSha256, members } = payload;
  assert.ok(payload.schemaVersion === 1 && monthPattern.test(month) && (kind === "registered" || kind === "rehearsal"));
  const staging = mkdtempSync(join(dirname(target), ".amber-market-restore-"));
  try {
    for (const [name, member] of Object.entries(members)) {
      assert.ok(name === regCalendar || holdingMember.test(name) || benchmarkMember.test(name), name);
      const raw = Buffer.from(member.data, "base64");
      assert.equal(sha256(raw), member.sha256, name);
      const path = join(staging, name);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, raw, { flag: "wx", mode: 0o600 });
    }
    const [selection, extra] = selections(staging, kind);
    assert.ok(selection && !extra && selection.month === month);
    const calendar = readFileSync(join(staging, regCalendar));
    assert.equal(selectionHash(staging, calendar, selection), selectionSha256);
    const verified = verifiedMembers(staging, calendar, selection, kind);
    assert.deepEqual([...verified.keys()].sort(), Object.keys(members).sort());
    const attempts = holdingAttempts(selection, verified, kind);
    renameSync(staging, target);
    return { status: "restored-and-verified", month, sha256: expected, members: verified.size,
      holdingReceipts: selection.holdings.length, benchmark: Boolean(selection.benchmark), holdingAttempts: attempts };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [mode, first, second, last, ...extra] = process.argv.slice(2);
  assert.ok(first && second && !extra.length && (mode === "sync" || mode === "rehearsal" || mode === "restore" && last),
    "Use sync RESEARCH_ROOT BACKUP_FOLDER [CALENDAR], rehearsal REHEARSAL_ROOT BACKUP_FOLDER [CALENDAR], or restore FILE NEW_DIRECTORY SHA256.");
  const result = mode === "restore" ? restoreMarketBackup(resolve(first), resolve(second), last!)
    : syncMarketBackups(resolve(first), resolve(second), mode === "rehearsal" ? "rehearsal" : "registered", last);
  console.log(encode(result));
}
