import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { Client } from "pg";
import { restoreMarketBackup } from "./valuation-research-market-backup.ts";

export type HostedMarketBackupKind = "registered" | "rehearsal";
export type HostedMarketBackupMetadata = {
  selectionSha256: string; sha256: string; benchmark: boolean; holdingReceipts: number; recordedAt: string;
};
const maxPayload = 16 * 1024 * 1024;
const maxDecoded = 128 * 1024 * 1024;
const digestPattern = /^[a-f0-9]{64}$/;
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function checkScope(kind: HostedMarketBackupKind, month: string) {
  if (!(["registered", "rehearsal"] as string[]).includes(kind) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    throw new Error("Invalid hosted monthly backup scope.");
  }
}
function database() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is required for hosted monthly backup storage.");
  return new Client({ connectionString, connectionTimeoutMillis: 20_000, query_timeout: 60_000 });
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
      benchmark: checked.benchmark, holdingReceipts: checked.holdingReceipts };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

type Row = { selection_sha256: string; payload_sha256: string; benchmark: boolean; holding_receipts: number; recorded_at: Date };
const metadata = (row: Row): HostedMarketBackupMetadata => ({ selectionSha256: row.selection_sha256,
  sha256: row.payload_sha256, benchmark: row.benchmark, holdingReceipts: row.holding_receipts,
  recordedAt: row.recorded_at.toISOString() });

export async function saveHostedMarketBackup(kind: HostedMarketBackupKind, month: string, bytes: Buffer) {
  const checked = validate(kind, month, bytes);
  const client = database();
  try {
    await client.connect();
    const saved = await client.query<Row>(`insert into valuation_research_monthly_backups
      (kind, month, selection_sha256, payload_sha256, payload, benchmark, holding_receipts)
      values ($1, $2, $3, $4, $5, $6, $7) on conflict (kind, month, selection_sha256) do nothing
      returning selection_sha256, payload_sha256, benchmark, holding_receipts, recorded_at`,
    [kind, month, checked.selectionSha256, checked.sha256, bytes, checked.benchmark, checked.holdingReceipts]);
    const existing = saved.rows[0] ?? (await client.query<Row>(`select selection_sha256, payload_sha256,
      benchmark, holding_receipts, recorded_at from valuation_research_monthly_backups
      where kind = $1 and month = $2 and selection_sha256 = $3`, [kind, month, checked.selectionSha256])).rows[0];
    if (!existing || existing.payload_sha256 !== checked.sha256 || existing.benchmark !== checked.benchmark ||
        existing.holding_receipts !== checked.holdingReceipts) throw new Error("The hosted monthly backup conflicts with immutable evidence.");
    return { ...metadata(existing), status: saved.rowCount === 1 ? "saved" as const : "already-saved" as const };
  } catch (error) {
    if (error instanceof Error && error.message === "The hosted monthly backup conflicts with immutable evidence.") throw error;
    throw new Error("Could not store the private hosted monthly backup.");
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

export async function loadHostedMarketBackup(kind: HostedMarketBackupKind, month: string, selectionSha256: string) {
  checkScope(kind, month);
  if (!digestPattern.test(selectionSha256)) throw new Error("Invalid hosted monthly backup selection digest.");
  const client = database();
  try {
    await client.connect();
    const row = (await client.query<Row & { payload: Buffer }>(`select selection_sha256, payload_sha256, payload,
      benchmark, holding_receipts, recorded_at from valuation_research_monthly_backups
      where kind = $1 and month = $2 and selection_sha256 = $3`, [kind, month, selectionSha256])).rows[0];
    if (!row) return null;
    const checked = validate(kind, month, row.payload);
    if (checked.sha256 !== row.payload_sha256 || checked.selectionSha256 !== selectionSha256 ||
        checked.benchmark !== row.benchmark || checked.holdingReceipts !== row.holding_receipts) {
      throw new Error("The hosted monthly backup failed its integrity check.");
    }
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
