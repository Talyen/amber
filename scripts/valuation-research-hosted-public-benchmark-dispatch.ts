import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Client } from "pg";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { hasHostedBenchmarkWindow } from "./valuation-research-hosted-benchmark-marker.ts";
import { packageHostedBenchmarkWindow, requiredHostedBenchmarkMonths } from "./valuation-research-hosted-benchmark-window.ts";
import { verifyHostedMarketBackupAccess, listHostedMarketBackups } from "./valuation-research-monthly-backup-store.ts";
import { publicBenchmarkWindows, type PublicBenchmarkWindow } from "./valuation-research-hosted-public-benchmark-clock.ts";
import { hostedPublicBenchmarkCheckpoint } from "./valuation-research-hosted-public-benchmark.ts";
import { listHostedPublicCaptureQuarters, publicCaptureHead, verifyPublicCaptureAccess } from "./valuation-research-public-capture-store.ts";
import { verifyHostedPublicPreparationAccess } from "./valuation-research-public-preparation-store.ts";
import type { CheckpointEvidence, CheckpointReceipt } from "./valuation-research-public-checkpoint-replay.ts";
import { calendarFrom } from "./valuation-research-public-shadow-review.ts";

const calendarFile = "research/valuation/prospective-calendar.json";
const registrationFile = "research/valuation/prospective-registration.json";
const maxEvidence = 16 * 1024 * 1024;
const maxSource = 256 * 1024 * 1024;
const digest = /^[a-f0-9]{64}$/;
type Schedule = ReturnType<typeof calendarFrom>;
type Head = Awaited<ReturnType<typeof publicCaptureHead>>;
type Operations = {
  now?: number; schedule?: Schedule;
  publicQuarters?: typeof listHostedPublicCaptureQuarters;
  head?: typeof publicCaptureHead;
  backups?: typeof listHostedMarketBackups;
  complete?: typeof hasPublishedHostedBenchmark;
  publish?: typeof hostedPublicBenchmarkCheckpoint;
};

function windows(schedule: Schedule, now: number) {
  const { schedule: registered } = JSON.parse(readFileSync(registrationFile, "utf8")) as {
    schedule: { firstFormationClose: string; primaryPortfolioHorizonYears: number; returnSensitivityHorizonsYears: number[] };
  };
  return publicBenchmarkWindows(schedule.calendar, registered.firstFormationClose, registered.primaryPortfolioHorizonYears,
    registered.returnSensitivityHorizonsYears, now);
}

function database() {
  assert.ok(process.env.DATABASE_URL, "DATABASE_URL is required for hosted benchmark checkpoint storage.");
  return new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 20_000, query_timeout: 60_000 });
}

/** Inspect the checkpoint's authenticated compact metadata without restoring the full source archive. */
export async function hasPublishedHostedBenchmark(window: PublicBenchmarkWindow, head: NonNullable<Head>) {
  assert.match(window.quarter, /^\d{4}q[1-4]$/);
  assert.match(head.sha256, digest);
  const client = database();
  try {
    await client.connect();
    const rows = (await client.query<{
      entry_sha256: string; evidence_sha256: string; payload_sha256: string; payload: Buffer;
      gzip_sha256: string | null; gzip_base64: string | null;
    }>(`select c.entry_sha256,c.evidence_sha256,c.payload_sha256,c.payload,o.gzip_sha256,o.gzip_base64
      from valuation_research_public_checkpoints c
      left join valuation_research_source_objects o on o.source_sha256=c.evidence_sha256
      where c.quarter=$1 and c.horizon=$2 and not exists
        (select 1 from valuation_research_public_checkpoints child
         where child.quarter=c.quarter and child.entry_sha256=c.entry_sha256 and child.horizon=c.horizon
           and child.parent_sha256=c.evidence_sha256)
      order by c.entry_sha256 limit 10001`, [window.quarter, window.horizon])).rows;
    assert.ok(rows.length <= 10000, "Too many public benchmark checkpoint heads.");
    for (const row of rows) {
      assert.ok(Buffer.isBuffer(row.payload) && row.payload.length <= maxEvidence && sha256(row.payload) === row.payload_sha256);
      const receipt = JSON.parse(row.payload.toString("utf8")) as CheckpointReceipt;
      assert.equal(encode(receipt), row.payload.toString("utf8"));
      assert.equal(receipt.quarter, `public-shadow-${window.quarter}`);
      assert.equal(receipt.entrySha256, row.entry_sha256);
      assert.equal(receipt.evidenceSha256, row.evidence_sha256);
      assert.equal(receipt.result.horizon, window.horizon);
      assert.ok(row.gzip_base64 && row.gzip_sha256, "A checkpoint evidence object is missing.");
      assert.ok(row.gzip_base64.length <= 48 * 1024 * 1024, "A checkpoint evidence object exceeds archive transport capacity.");
      const compressed = Buffer.from(row.gzip_base64, "base64");
      assert.equal(sha256(compressed), row.gzip_sha256);
      const raw = gunzipSync(compressed, { maxOutputLength: maxSource });
      assert.equal(sha256(raw), row.evidence_sha256);
      const evidence = JSON.parse(raw.toString("utf8")) as CheckpointEvidence;
      assert.equal(evidence.quarter, receipt.quarter);
      assert.equal(evidence.entrySha256, receipt.entrySha256);
      assert.equal(evidence.decisionManifestSha256, receipt.decisionManifestSha256);
      assert.equal(evidence.horizon, window.horizon);
      if (hasHostedBenchmarkWindow(evidence, receipt.result,
        { captureSha256: head.sha256, from: window.from, through: window.through })) return true;
    }
    return false;
  } finally { await client.end(); }
}

export async function verifyHostedPublicBenchmark() {
  const client = database();
  try {
    await client.connect();
    const row = (await client.query<{ r: boolean; w: boolean }>(`select
      has_table_privilege(current_user,to_regclass('public.valuation_research_public_checkpoints'),'SELECT') as r,
      has_table_privilege(current_user,to_regclass('public.valuation_research_public_checkpoints'),'INSERT') as w`)).rows[0];
    assert.ok(row?.r && row.w, "Hosted public checkpoint read/write access is unavailable.");
  } finally { await client.end(); }
  await Promise.all([verifyHostedMarketBackupAccess(), verifyPublicCaptureAccess(), verifyHostedPublicPreparationAccess()]);
  return { status: "verified" as const };
}

/**
 * Check old windows from cheap metadata first, then publish at most one new
 * complete window. A day-based rotation keeps an incomplete cohort from
 * monopolizing the next available slot.
 */
export async function dispatchHostedPublicBenchmark(operations: Operations = {}) {
  const now = operations.now ?? Date.now(), schedule = operations.schedule ?? calendarFrom(calendarFile);
  const due = windows(schedule, now);
  if (!due.length) return { status: "waiting-for-benchmark-maturity" as const, due: 0 };
  const available = new Set(await (operations.publicQuarters ?? listHostedPublicCaptureQuarters)("entry"));
  const monthCache = new Map<string, Awaited<ReturnType<typeof listHostedMarketBackups>>>();
  const headCache = new Map<string, Head>();
  const list = operations.backups ?? listHostedMarketBackups;
  const getMonth: typeof listHostedMarketBackups = async (kind, month) => {
    assert.equal(kind, "registered");
    assert.ok(month);
    if (!monthCache.has(month)) monthCache.set(month, await list(kind, month));
    return monthCache.get(month)!;
  };
  const first = Math.floor(now / 86_400_000) % due.length;
  const ordered = [...due.slice(first), ...due.slice(0, first)];
  const missingEntries = new Set<string>(), missingMonths = new Set<string>();
  const invalidCheckpoints: { quarter: string; horizon: number }[] = [];
  let complete = 0;
  for (const window of ordered) {
    if (!available.has(window.quarter)) { missingEntries.add(window.quarter); continue; }
    if (!headCache.has(window.quarter)) headCache.set(window.quarter, await (operations.head ?? publicCaptureHead)(window.quarter));
    const head = headCache.get(window.quarter);
    assert.ok(head?.kind === "entry", "A listed public entry capture is missing or changed.");
    try {
      if (await (operations.complete ?? hasPublishedHostedBenchmark)(window, head)) { complete++; continue; }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (error instanceof assert.AssertionError || error instanceof SyntaxError || code === "Z_DATA_ERROR" || code === "Z_BUF_ERROR") {
        invalidCheckpoints.push({ quarter: window.quarter, horizon: window.horizon });
        continue;
      }
      throw error;
    }
    const months = [...requiredHostedBenchmarkMonths(schedule.calendar, window.from, window.through, now).keys()];
    let availableSources = true;
    for (const month of months) {
      const backups = await getMonth("registered", month);
      if (!backups.some((item) => item.month === month && item.benchmark && Date.parse(item.recordedAt) <= now)) {
        missingMonths.add(month);
        availableSources = false;
      }
    }
    if (!availableSources) continue;
    const result = await (operations.publish ?? hostedPublicBenchmarkCheckpoint)(window.quarter, window.horizon, "publish", {
      schedule,
      ...(operations.head ? { head: operations.head } : {}),
      packageWindow: (calendar, from, through, destination, timestamp) =>
        packageHostedBenchmarkWindow(calendar, from, through, destination, timestamp, { list: getMonth }),
    });
    return { status: "benchmark-checkpoint-processed" as const, quarter: window.quarter, horizon: window.horizon,
      result: result.status, due: due.length, missingEntryQuarters: [...missingEntries].sort(),
      missingMonths: [...missingMonths].sort(), invalidCheckpoints };
  }
  return { status: invalidCheckpoints.length ? "benchmark-checkpoint-evidence-invalid" as const :
    missingEntries.size ? "benchmark-entry-evidence-incomplete" as const :
    missingMonths.size ? "waiting-for-benchmark-sources" as const : "benchmark-checkpoints-current" as const,
    due: due.length, complete, missingEntryQuarters: [...missingEntries].sort(), missingMonths: [...missingMonths].sort(), invalidCheckpoints };
}

if (import.meta.main) {
  const [command, ...extra] = process.argv.slice(2);
  assert.ok(!extra.length && (command === "verify" || command === "tick"), "Use verify or tick.");
  try {
    const result = command === "verify" ? await verifyHostedPublicBenchmark() : await dispatchHostedPublicBenchmark();
    console.log(JSON.stringify(result));
    if (result.status === "benchmark-entry-evidence-incomplete" || result.status === "benchmark-checkpoint-evidence-invalid") process.exitCode = 1;
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    console.error(typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? `Hosted benchmark dispatch failed (SQLSTATE ${code}).` :
      error instanceof Error ? error.message : "Hosted benchmark dispatch failed.");
    process.exitCode = 1;
  }
}
