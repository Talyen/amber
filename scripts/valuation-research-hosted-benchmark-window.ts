import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  completedBenchmarkMonths, firstBenchmarkMonth, packageBenchmarkWindow,
} from "./valuation-research-benchmark-archive.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { restoreHostedMarketMonths } from "./valuation-research-hosted-market-restore.ts";
import { listHostedMarketBackups, loadHostedMarketBackup } from "./valuation-research-monthly-backup-store.ts";
import type { ResearchCalendar } from "./valuation-research-time.ts";

const benchmarkDirectory = "prospective-benchmark-monthly";
type Options = { list?: typeof listHostedMarketBackups; load?: typeof loadHostedMarketBackup };

/** Use the latest completed window that covers each session, including its opening anchor. */
export function requiredHostedBenchmarkMonths(calendar: ResearchCalendar, from: string, through: string, now: number) {
  assert.ok(from < through, "Use at least two registered benchmark closes.");
  calendar.session(from);
  calendar.session(through);
  const available = completedBenchmarkMonths(calendar, firstBenchmarkMonth, now);
  const selected = new Map<string, (typeof available)[number]>();
  for (const { date } of calendar.sessionsBetween(from, through)) {
    const window = available.findLast((candidate) => candidate.from <= date && date <= candidate.through);
    if (!window) throw new Error(`No completed registered benchmark month covers ${date}.`);
    selected.set(window.month, window);
  }
  return selected;
}

/** Materialize checkpoint-ready benchmark inputs from immutable hosted evidence. */
export async function packageHostedBenchmarkWindow(calendar: ResearchCalendar, from: string, through: string,
  destination: string, now: number, options: Options = {}) {
  const output = resolve(destination);
  assert.ok(!existsSync(output), "Use a fresh benchmark evidence directory.");
  const windows = requiredHostedBenchmarkMonths(calendar, from, through, now);
  const months = [...windows.keys()];
  const list = options.list ?? listHostedMarketBackups;
  const revisions = new Map<string, Awaited<ReturnType<typeof listHostedMarketBackups>>>();
  for (const month of months) {
    const rows = await list("registered", month);
    assert.ok(rows.every((row) => row.month === month), "Hosted benchmark metadata belongs to another month.");
    revisions.set(month, rows.filter((row) => row.benchmark && Date.parse(row.recordedAt) <= now));
  }
  const missing = months.filter((month) => !revisions.get(month)?.length);
  if (missing.length) throw new Error(`Hosted benchmark archives are missing for ${missing.join(", ")}.`);

  const root = mkdtempSync(join(tmpdir(), "amber-hosted-benchmark-window-"));
  try {
    const restored = await restoreHostedMarketMonths(root, months, {
      list: async (_kind, month) => revisions.get(month ?? "") ?? [],
      load: options.load,
      directories: [benchmarkDirectory],
    });
    const staging = mkdtempSync(join(dirname(output), ".hosted-benchmark-"));
    try {
      const bundle = join(staging, "bundle");
      const receipt = packageBenchmarkWindow(join(root, benchmarkDirectory), calendar, from, through, bundle, now, windows);
      chmodSync(bundle, 0o700);
      const packageSha256 = sha256(readFileSync(join(bundle, "benchmark-package.json")));
      const provenance = {
        schemaVersion: 1, from, through, packageSha256,
        archives: restored.map(({ month, selectionSha256, sha256: digest }) => ({ month, selectionSha256, sha256: digest })),
      };
      writeFileSync(join(bundle, "hosted-benchmark-window.json"), encode(provenance), { flag: "wx", mode: 0o600 });
      assert.ok(!existsSync(output), "Use a fresh benchmark evidence directory.");
      renameSync(bundle, output);
      return { ...provenance, coverage: receipt.coverage };
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
