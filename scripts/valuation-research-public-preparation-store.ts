import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { prospectiveQuarter, readProspectiveCalendar } from "./valuation-research-prospective-clock.ts";
import { Client } from "pg";
import { gunzipSync } from "node:zlib";
import { publicPreparationWindow } from "./valuation-research-public-shadow-preparation.ts";
import { InvalidStoredResearchEvidence } from "./valuation-research-evidence-error.ts";
import { validateHostedPublicPreparation } from "./valuation-research-public-hosted-bundle.ts";

const maximumPayloadBytes = 64 * 1024 * 1024;
// Leave one minute for the bounded database write to commit before close.
const regularPublishMargin = 60_000;
const quarterPattern = /^[0-9]{4}q[1-4]$/;

type StoredPreparation = { sha256: string; bytes: Buffer };
export type HostedPreparationReceipt = { sha256: string; status: "stored" | "already-stored" };

function checkQuarter(quarter: string) {
  if (!quarterPattern.test(quarter)) throw new Error("Invalid hosted preparation quarter.");
}

function database() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is required for hosted preparation storage.");
  return new Client({ connectionString, connectionTimeoutMillis: 20_000, query_timeout: 60_000 });
}

function digest(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function saveHostedPublicPreparation(quarter: string, bytes: Buffer, basis: "early-backup" | "regular" = "early-backup"): Promise<HostedPreparationReceipt> {
  checkQuarter(quarter);
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > maximumPayloadBytes) {
    throw new Error("The hosted preparation must be a nonempty archive of at most 64 MiB.");
  }
  validateHostedPublicPreparation(quarter, bytes);
  let regularDeadline: string | undefined;
  if (basis === "regular") {
    const bundle = JSON.parse(gunzipSync(bytes, { maxOutputLength: 96 * 1024 * 1024 }).toString("utf8")) as {
      verified: { basis: string; observedAt: string; decision: { closeAt: string } };
    };
    const close = Date.parse(bundle.verified.decision.closeAt);
    const observed = Date.parse(bundle.verified.observedAt);
    if (bundle.verified.basis !== "regular" || !(observed >= close - publicPreparationWindow && observed < close)) {
      throw new Error("The regular preparation must be observed within four hours of the decision close.");
    }
    regularDeadline = new Date(close - regularPublishMargin).toISOString();
    if (Date.now() >= Date.parse(regularDeadline)) throw new Error("The regular preparation must be published before the decision close.");
  }
  const table = basis === "regular" ? "valuation_research_regular_preparations" : "valuation_research_hosted_preparations";
  const sha256 = digest(bytes);
  const client = database();
  try {
    await client.connect();
    if (basis === "regular") {
      await client.query("set statement_timeout = '20s'");
      await client.query("select pg_advisory_lock(hashtext('amber-public-preparation'), hashtext($1))", [quarter]);
    }
    const saved = basis === "regular" ? await client.query<{ payload_sha256: string }>(
      `insert into ${table} (quarter, payload_sha256, payload, recorded_at)
       select $1, $2, $3, clock_timestamp() where clock_timestamp() < $4::timestamptz
       on conflict (quarter) do nothing returning payload_sha256`, [quarter, sha256, bytes, regularDeadline],
    ) : await client.query<{ payload_sha256: string }>(
      `insert into ${table} (quarter, payload_sha256, payload) values ($1, $2, $3)
       on conflict (quarter) do nothing returning payload_sha256`, [quarter, sha256, bytes],
    );
    if (saved.rowCount === 1) return { sha256, status: "stored" };
    const current = await client.query<{ payload_sha256: string }>(
      `select payload_sha256 from ${table} where quarter = $1`,
      [quarter],
    );
    if (!current.rows[0] && basis === "regular") throw new Error("The regular preparation must be published before the decision close.");
    if (current.rows[0]?.payload_sha256 !== sha256) {
      throw new Error("The hosted preparation conflicts with the immutable archive for this quarter.");
    }
    return { sha256, status: "already-stored" };
  } finally {
    await client.end();
  }
}

export async function loadHostedPublicPreparation(quarter: string, basis: "early-backup" | "regular" = "early-backup"): Promise<StoredPreparation | null> {
  const table = basis === "regular" ? "valuation_research_regular_preparations" : "valuation_research_hosted_preparations";
  checkQuarter(quarter);
  const client = database();
  try {
    await client.connect();
    const result = await client.query<{ payload_sha256: string; payload: Buffer }>(
      `select payload_sha256, payload from ${table} where quarter = $1`,
      [quarter],
    );
    const row = result.rows[0];
    if (!row) return null;
    const bytes = row.payload;
    if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > maximumPayloadBytes ||
        digest(bytes) !== row.payload_sha256) {
      throw new InvalidStoredResearchEvidence("The hosted preparation failed its stored payload integrity check.");
    }
    return { sha256: row.payload_sha256, bytes };
  } finally {
    await client.end();
  }
}

export async function hostedPublicPreparationDigest(quarter: string, basis: "early-backup" | "regular" = "early-backup"): Promise<string | null> {
  const table = basis === "regular" ? "valuation_research_regular_preparations" : "valuation_research_hosted_preparations";
  checkQuarter(quarter);
  const client = database();
  try {
    await client.connect();
    const result = await client.query<{ payload_sha256: string }>(
      `select payload_sha256 from ${table} where quarter = $1`,
      [quarter],
    );
    return result.rows[0]?.payload_sha256 ?? null;
  } finally {
    await client.end();
  }
}

// Fix the preparation before the first hosted decision attempt. Later saves cannot
// change the evidence used by retries or by recurring-quarter replay trust.
export async function selectHostedPublicPreparation(quarter: string): Promise<StoredPreparation | null> {
  checkQuarter(quarter);
  const client = database();
  try {
    const calendar = readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8")));
    const close = Date.parse(prospectiveQuarter(calendar, quarter).decision.closeAt);
    const deadline = new Date(close - regularPublishMargin).toISOString();
    await client.connect();
    await client.query("set statement_timeout = '20s'");
    await client.query("select pg_advisory_lock(hashtext('amber-public-preparation'), hashtext($1))", [quarter]);
    await client.query(`insert into valuation_research_preparation_selections (quarter, basis, payload_sha256)
      select $1, basis, payload_sha256 from (
        select 'regular' as basis, payload_sha256, 0 as priority from valuation_research_regular_preparations
          where quarter = $1 and recorded_at < $2::timestamptz
        union all
        select 'early-backup' as basis, payload_sha256, 1 as priority from valuation_research_hosted_preparations where quarter = $1
      ) candidates order by priority limit 1 on conflict (quarter) do nothing`, [quarter, deadline]);
  } finally { await client.end(); }
  return loadSelectedHostedPublicPreparation(quarter);
}

export async function loadSelectedHostedPublicPreparation(quarter: string): Promise<StoredPreparation | null> {
  checkQuarter(quarter);
  const client = database();
  let selection: { basis: "early-backup" | "regular"; payload_sha256: string } | undefined;
  try {
    await client.connect();
    selection = (await client.query<{ basis: "early-backup" | "regular"; payload_sha256: string }>(
      "select basis, payload_sha256 from valuation_research_preparation_selections where quarter = $1", [quarter])).rows[0];
    if (selection?.basis === "regular") {
      const calendar = readProspectiveCalendar(JSON.parse(readFileSync("research/valuation/prospective-calendar.json", "utf8")));
      const close = Date.parse(prospectiveQuarter(calendar, quarter).decision.closeAt);
      const deadline = new Date(close - regularPublishMargin).toISOString();
      const valid = await client.query<{ eligible: boolean }>(`select exists (
        select 1 from valuation_research_regular_preparations
        where quarter = $1 and payload_sha256 = $2 and recorded_at < $3::timestamptz
      ) as eligible`, [quarter, selection.payload_sha256, deadline]);
      if (!valid.rows[0]?.eligible) throw new InvalidStoredResearchEvidence("The selected regular preparation missed its publication deadline.");
    }
  } finally { await client.end(); }
  // Existing captures predate the selection table and used the original slot.
  const stored = await loadHostedPublicPreparation(quarter, selection?.basis ?? "early-backup");
  if (selection && (!stored || stored.sha256 !== selection.payload_sha256)) {
    throw new InvalidStoredResearchEvidence("The selected hosted preparation is missing or changed.");
  }
  return stored;
}

export async function verifyHostedPublicPreparationAccess(): Promise<void> {
  const client = database();
  try {
    await client.connect();
    const result = await client.query<{ can_read: boolean | null; can_insert: boolean | null }>(
      `select
         has_table_privilege(current_user, to_regclass('public.valuation_research_hosted_preparations'), 'SELECT') as can_read,
         has_table_privilege(current_user, to_regclass('public.valuation_research_hosted_preparations'), 'INSERT')
           and has_table_privilege(current_user, to_regclass('public.valuation_research_regular_preparations'), 'SELECT')
           and has_table_privilege(current_user, to_regclass('public.valuation_research_regular_preparations'), 'INSERT')
           and has_table_privilege(current_user, to_regclass('public.valuation_research_preparation_selections'), 'SELECT')
           and has_table_privilege(current_user, to_regclass('public.valuation_research_preparation_selections'), 'INSERT') as can_insert`,
    );
    if (!result.rows[0]?.can_read || !result.rows[0].can_insert) {
      throw new Error("Hosted preparation storage requires SELECT and INSERT access.");
    }
  } finally {
    await client.end();
  }
}
