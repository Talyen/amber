import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { Client } from "pg";
import { restoreMarketBackup, type MarketHoldingAttempt } from "./valuation-research-market-backup.ts";
import { isDate } from "./valuation-research-time.ts";

export type HostedMarketBackupKind = "registered" | "rehearsal";
export type HostedMarketBackupMetadata = {
  selectionSha256: string; sha256: string; benchmark: boolean; holdingReceipts: number; recordedAt: string;
};
export type HostedHoldingAttempt = MarketHoldingAttempt & { month: string };
const maxPayload = 16 * 1024 * 1024;
const maxDecoded = 128 * 1024 * 1024;
const digestPattern = /^[a-f0-9]{64}$/;
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function checkScope(kind: HostedMarketBackupKind, month: string) {
  if (!(["registered", "rehearsal"] as string[]).includes(kind) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    throw new Error("Invalid hosted monthly backup scope.");
  }
}
function database(direct = false) {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is required for hosted monthly backup storage.");
  const url = new URL(connectionString);
  if (direct && url.hostname.endsWith(".neon.tech")) url.hostname = url.hostname.replace(/-pooler(?=\.)/, "");
  return new Client({ connectionString: url.href, connectionTimeoutMillis: 20_000, query_timeout: 60_000 });
}

function validate(kind: HostedMarketBackupKind, month: string, bytes: Buffer) {
  checkScope(kind, month);
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > maxPayload) {
    throw new Error("A hosted monthly backup must be at most 16 MiB.");
  }
  const envelope = JSON.parse(gunzipSync(bytes, { maxOutputLength: maxDecoded }).toString("utf8")) as
    { kind?: unknown; month?: unknown; selectionSha256?: unknown };
  if (envelope.kind !== kind || envelope.month !== month || typeof envelope.selectionSha256 !== "string" ||
      !digestPattern.test(envelope.selectionSha256)) throw new Error("Invalid hosted monthly backup envelope.");
  const digest = sha256(bytes);
  const temp = mkdtempSync(join(tmpdir(), "amber-hosted-monthly-"));
  try {
    const file = join(temp, "payload.gz");
    writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
    const checked = restoreMarketBackup(file, join(temp, "restored"), digest);
    if (checked.month !== month || checked.holdingReceipts > 10000) throw new Error("Invalid hosted monthly backup contents.");
    return { selectionSha256: envelope.selectionSha256, sha256: digest,
      benchmark: checked.benchmark, holdingReceipts: checked.holdingReceipts, holdingAttempts: checked.holdingAttempts };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

type Row = { selection_sha256: string; payload_sha256: string; benchmark: boolean; holding_receipts: number; recorded_at: Date };
type HoldingProjection = { holding_attempts: MarketHoldingAttempt[] | null };
const metadata = (row: Row): HostedMarketBackupMetadata => ({ selectionSha256: row.selection_sha256,
  sha256: row.payload_sha256, benchmark: row.benchmark, holdingReceipts: row.holding_receipts,
  recordedAt: row.recorded_at.toISOString() });

async function saveOnClient(client: Client, kind: HostedMarketBackupKind, month: string, bytes: Buffer) {
  const checked = validate(kind, month, bytes);
  try {
    const saved = await client.query<Row & HoldingProjection>(`insert into valuation_research_monthly_backups
      (kind, month, selection_sha256, payload_sha256, payload, benchmark, holding_receipts, holding_attempts)
      values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb) on conflict (kind, month, selection_sha256) do nothing
      returning selection_sha256, payload_sha256, benchmark, holding_receipts, recorded_at, holding_attempts`,
    [kind, month, checked.selectionSha256, checked.sha256, bytes, checked.benchmark, checked.holdingReceipts,
      JSON.stringify(checked.holdingAttempts)]);
    const existing = saved.rows[0] ?? (await client.query<Row & HoldingProjection>(`select selection_sha256, payload_sha256,
      benchmark, holding_receipts, recorded_at, holding_attempts from valuation_research_monthly_backups
      where kind = $1 and month = $2 and selection_sha256 = $3`, [kind, month, checked.selectionSha256])).rows[0];
    if (!existing || existing.payload_sha256 !== checked.sha256 || existing.benchmark !== checked.benchmark ||
        existing.holding_receipts !== checked.holdingReceipts) throw new Error("The hosted monthly backup conflicts with immutable evidence.");
    if (existing.holding_attempts !== null) assert.deepEqual(existing.holding_attempts, checked.holdingAttempts);
    return { ...metadata(existing), status: saved.rowCount === 1 ? "saved" as const : "already-saved" as const };
  } catch (error) {
    if (error instanceof Error && error.message === "The hosted monthly backup conflicts with immutable evidence.") throw error;
    throw new Error("Could not store the private hosted monthly backup.");
  }
}

// The schedule reads receipt metadata directly. Archives written before the
// projection was added still work by replaying only those older payloads.
export async function listHostedHoldingAttempts(): Promise<HostedHoldingAttempt[]> {
  const client = database();
  try {
    await client.connect();
    const { rows } = await client.query<Row & HoldingProjection & { month: string; payload: Buffer | null }>(`
      select month, selection_sha256, payload_sha256, benchmark, holding_receipts, recorded_at, holding_attempts,
        case when holding_attempts is null then payload end as payload
      from valuation_research_monthly_backups
      where kind = 'registered' and holding_receipts > 0
      order by month, recorded_at, selection_sha256
    `);
    const attempts = new Map<string, HostedHoldingAttempt>();
    for (const row of rows) {
      let projected = row.holding_attempts;
      if (projected === null) {
        assert.ok(row.payload);
        projected = verifyRow("registered", row.month, { ...row, payload: row.payload }).holdingAttempts;
      }
      assert.equal(projected.length, row.holding_receipts);
      for (const attempt of projected) {
        assert.ok((attempt.series === "public" || attempt.series === "product") && /^\d{4}q[1-4]$/.test(attempt.quarter) &&
          isDate(attempt.day) && digestPattern.test(attempt.sha256) &&
          (attempt.status === "captured" || attempt.status === "missing-source-responses") &&
          (attempt.dividendRowsChecked === undefined || attempt.dividendRowsChecked === true), "Invalid hosted holding attempt.");
        const key = `${row.month}/${attempt.series}/${attempt.quarter}/${attempt.day}`;
        const next = { ...attempt, month: row.month };
        const previous = attempts.get(key);
        if (previous) assert.deepEqual(previous, next, "Hosted holding revisions disagree about an attempt.");
        else attempts.set(key, next);
      }
    }
    return [...attempts.values()];
  } finally { await client.end(); }
}

export async function saveHostedMarketBackup(kind: HostedMarketBackupKind, month: string, bytes: Buffer) {
  const client = database();
  try {
    await client.connect();
    return await saveOnClient(client, kind, month, bytes);
  } finally { await client.end(); }
}

// All hosted month writers must use this lock. The bound save runs on the
// lock-holding session, so losing that session cannot publish after unlock.
export async function withHostedMarketMonthLock<T>(month: string,
  callback: (save: (kind: HostedMarketBackupKind, bytes: Buffer) => ReturnType<typeof saveHostedMarketBackup>) => Promise<T>):
  Promise<{ acquired: false } | { acquired: true; result: T }> {
  checkScope("registered", month);
  const client = database(true);
  let lost = false;
  client.on("error", () => { lost = true; });
  try {
    await client.connect();
    const key = `amber-hosted-market-month:${month}`;
    const lock = await client.query<{ acquired: boolean }>("select pg_try_advisory_lock(hashtextextended($1, 0)) as acquired", [key]);
    if (!lock.rows[0]?.acquired) return { acquired: false };
    const result = await callback(async (kind, bytes) => {
      if (lost) throw new Error("The hosted monthly lock connection was lost.");
      return saveOnClient(client, kind, month, bytes);
    });
    if (lost) throw new Error("The hosted monthly lock connection was lost.");
    const release = await client.query<{ released: boolean }>("select pg_advisory_unlock(hashtextextended($1, 0)) as released", [key]);
    if (!release.rows[0]?.released) throw new Error("The hosted monthly lock was lost before completion.");
    return { acquired: true, result };
  } finally { await client.end(); }
}

export async function listHostedMarketBackups(kind: HostedMarketBackupKind, month?: string): Promise<(HostedMarketBackupMetadata & { month: string })[]> {
  checkScope(kind, month ?? "2000-01");
  const client = database();
  try {
    await client.connect();
    const rows = await client.query<Row & { month: string }>(`select month, selection_sha256, payload_sha256, benchmark, holding_receipts, recorded_at
      from valuation_research_monthly_backups where kind = $1 and ($2::text is null or month = $2)
      order by month, recorded_at, selection_sha256 limit 10001`, [kind, month ?? null]);
    if (rows.rows.length > 10000) throw new Error("Too many hosted monthly backup revisions.");
    return rows.rows.map((row) => ({ ...metadata(row), month: row.month }));
  } finally { await client.end(); }
}

function verifyRow(kind: HostedMarketBackupKind, month: string, row: Row & HoldingProjection & { payload: Buffer }) {
  const checked = validate(kind, month, row.payload);
  if (checked.sha256 !== row.payload_sha256 || checked.selectionSha256 !== row.selection_sha256 ||
      checked.benchmark !== row.benchmark || checked.holdingReceipts !== row.holding_receipts) {
    throw new Error("The hosted monthly backup failed its integrity check.");
  }
  if (row.holding_attempts !== null) assert.deepEqual(row.holding_attempts, checked.holdingAttempts);
  return checked;
}

export async function loadHostedMarketBackup(kind: HostedMarketBackupKind, month: string, selectionSha256: string) {
  checkScope(kind, month);
  if (!digestPattern.test(selectionSha256)) throw new Error("Invalid hosted monthly backup selection digest.");
  const client = database();
  try {
    await client.connect();
    const row = (await client.query<Row & HoldingProjection & { payload: Buffer }>(`select selection_sha256, payload_sha256, payload,
      benchmark, holding_receipts, recorded_at, holding_attempts from valuation_research_monthly_backups
      where kind = $1 and month = $2 and selection_sha256 = $3`, [kind, month, selectionSha256])).rows[0];
    if (!row) return null;
    const checked = verifyRow(kind, month, row);
    return { sha256: checked.sha256, bytes: row.payload };
  } finally { await client.end(); }
}

export async function verifyHostedMarketBackupAccess() {
  const client = database();
  try {
    await client.connect();
    const row = (await client.query<{ can_read: boolean; can_insert: boolean }>(`select
      has_table_privilege(current_user, to_regclass('public.valuation_research_monthly_backups'), 'SELECT') as can_read,
      has_table_privilege(current_user, to_regclass('public.valuation_research_monthly_backups'), 'INSERT') as can_insert`)).rows[0];
    if (!row?.can_read || !row.can_insert) throw new Error("Hosted monthly backup read/write access is unavailable.");
  } finally { await client.end(); }
}
