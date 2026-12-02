import { createHash } from "node:crypto";
import { Client } from "pg";
import { InvalidStoredResearchEvidence } from "./valuation-research-evidence-error.ts";
import { encode } from "./valuation-research-engine-archive.ts";
import { validatePublicCaptureBundle, type PublicCaptureTrust } from "./valuation-research-public-capture-bundle.ts";

export type PublicCaptureKind = "decision-attempt" | "decision" | "entry";
export type PublicCaptureHead = {
  sequence: number;
  kind: PublicCaptureKind;
  parentSha256: string | null;
  sha256: string;
};
export type PublicCaptureRecord = PublicCaptureHead & { bytes: Buffer };
export type PublicCaptureReceipt = { sequence: number; sha256: string; status: "stored" | "already-stored" };

const quarterPattern = /^[0-9]{4}q[1-4]$/;
const hashPattern = /^[a-f0-9]{64}$/;
const maximumPayloadBytes = 128 * 1024 * 1024;

type MetadataRow = { sequence: number; kind: PublicCaptureKind; parent_sha256: string | null; payload_sha256: string };

function checkQuarter(quarter: string) {
  if (!quarterPattern.test(quarter)) throw new Error("Invalid public capture quarter.");
}

function database(direct = false) {
  const configured = process.env.DATABASE_URL;
  if (!configured) throw new Error("DATABASE_URL is required for public capture storage.");
  const url = new URL(configured);
  if (direct && url.hostname.endsWith(".neon.tech")) {
    url.hostname = url.hostname.replace(/-pooler(?=\.)/, "");
  }
  return new Client({ connectionString: url.href, connectionTimeoutMillis: 20_000, query_timeout: 120_000 });
}

function metadata(row: MetadataRow): PublicCaptureHead {
  return { sequence: row.sequence, kind: row.kind, parentSha256: row.parent_sha256, sha256: row.payload_sha256 };
}

function digest(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function savePublicCaptureRecord(quarter: string, kind: PublicCaptureKind,
  parentSha256: string | null, bytes: Buffer, trust?: PublicCaptureTrust): Promise<PublicCaptureReceipt> {
  checkQuarter(quarter);
  if (!["decision-attempt", "decision", "entry"].includes(kind)) throw new Error("Invalid public capture stage.");
  if (parentSha256 !== null && !hashPattern.test(parentSha256) || parentSha256 === null && kind === "entry") {
    throw new Error("Invalid public capture parent.");
  }
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > maximumPayloadBytes) {
    throw new Error("The public capture must be a nonempty archive of at most 128 MiB.");
  }
  const { baselineSha256, manifestSha256 } = validatePublicCaptureBundle(quarter, kind, bytes, trust);
  if (!hashPattern.test(baselineSha256) || !hashPattern.test(manifestSha256)) {
    throw new Error("The public capture has invalid manifest digests.");
  }
  if (parentSha256 === null && baselineSha256 !== digest(Buffer.from(encode({})))) {
    throw new Error("The first public capture must have an empty baseline.");
  }
  const sha256 = digest(bytes);
  const client = database();
  try {
    await client.connect();
    const saved = parentSha256 === null
      ? await client.query<{ sequence: number }>(
        `insert into valuation_research_public_capture
           (quarter, sequence, kind, parent_sha256, baseline_sha256, manifest_sha256, payload_sha256, payload)
         values ($1, 0, $2, null, $3, $4, $5, $6) on conflict do nothing returning sequence`,
        [quarter, kind, baselineSha256, manifestSha256, sha256, bytes],
      )
      : await client.query<{ sequence: number }>(
        `insert into valuation_research_public_capture
           (quarter, sequence, kind, parent_sha256, baseline_sha256, manifest_sha256, payload_sha256, payload)
         select $1, parent.sequence + 1, $2, parent.payload_sha256, $4, $5, $6, $7
         from valuation_research_public_capture parent
         where parent.quarter = $1 and parent.payload_sha256 = $3
           and parent.manifest_sha256 = $4 and parent.kind = any($8::text[])
           and not exists (
             select 1 from valuation_research_public_capture child
             where child.quarter = parent.quarter and child.parent_sha256 = parent.payload_sha256
           )
         on conflict do nothing returning sequence`,
        [quarter, kind, parentSha256, baselineSha256, manifestSha256, sha256, bytes,
          kind === "entry" ? ["decision", "entry"] : ["decision-attempt"]],
      );
    if (saved.rowCount === 1) return { sequence: saved.rows[0].sequence, sha256, status: "stored" };
    const current = await client.query<MetadataRow>(
      `select sequence, kind, parent_sha256, payload_sha256 from valuation_research_public_capture
       where quarter = $1 and parent_sha256 is not distinct from $2`,
      [quarter, parentSha256],
    );
    const existing = current.rows[0];
    if (existing?.payload_sha256 !== sha256 || existing.kind !== kind) {
      throw new Error("The public capture parent is missing, finalized, or already has a different successor.");
    }
    return { sequence: existing.sequence, sha256, status: "already-stored" };
  } finally {
    await client.end();
  }
}

export async function publicCaptureHead(quarter: string): Promise<PublicCaptureHead | null> {
  checkQuarter(quarter);
  const client = database();
  try {
    await client.connect();
    const result = await client.query<MetadataRow>(
      `select sequence, kind, parent_sha256, payload_sha256 from valuation_research_public_capture
       where quarter = $1 order by sequence desc limit 1`,
      [quarter],
    );
    return result.rows[0] ? metadata(result.rows[0]) : null;
  } finally {
    await client.end();
  }
}

export async function listHostedPublicCaptureQuarters(kind: "decision" | "entry" = "decision"): Promise<string[]> {
  const client = database();
  try {
    await client.connect();
    const result = await client.query<{ quarter: string }>(
      "select distinct quarter from valuation_research_public_capture where kind = $1 order by quarter", [kind],
    );
    return result.rows.map(({ quarter }) => quarter);
  } finally {
    await client.end();
  }
}

export async function loadPublicCaptureRecord(quarter: string, sha256: string): Promise<PublicCaptureRecord | null> {
  checkQuarter(quarter);
  if (!hashPattern.test(sha256)) throw new Error("Invalid public capture digest.");
  const client = database();
  try {
    await client.connect();
    const result = await client.query<MetadataRow & { payload: Buffer }>(
      `select sequence, kind, parent_sha256, payload_sha256, payload from valuation_research_public_capture
       where quarter = $1 and payload_sha256 = $2`,
      [quarter, sha256],
    );
    const row = result.rows[0];
    if (!row) return null;
    if (!Buffer.isBuffer(row.payload) || row.payload.length === 0 || row.payload.length > maximumPayloadBytes ||
        digest(row.payload) !== sha256) {
      throw new InvalidStoredResearchEvidence("The public capture failed its stored payload integrity check.");
    }
    return { ...metadata(row), bytes: row.payload };
  } finally {
    await client.end();
  }
}

export async function verifyPublicCaptureAccess(): Promise<void> {
  const client = database(true);
  try {
    await client.connect();
    const result = await client.query<{ can_read: boolean | null; can_insert: boolean | null }>(
      `select
         has_table_privilege(current_user, to_regclass('public.valuation_research_public_capture'), 'SELECT') as can_read,
         has_table_privilege(current_user, to_regclass('public.valuation_research_public_capture'), 'INSERT') as can_insert`,
    );
    if (!result.rows[0]?.can_read || !result.rows[0].can_insert) {
      throw new Error("Public capture storage requires SELECT and INSERT access.");
    }
  } finally {
    await client.end();
  }
}

export async function withPublicCaptureLock<T>(quarter: string, callback: () => Promise<T>):
  Promise<{ acquired: false } | { acquired: true; result: T }> {
  checkQuarter(quarter);
  const client = database(true);
  let lost = false;
  client.on("error", () => { lost = true; });
  try {
    await client.connect();
    const key = `amber-public-capture:${quarter}`;
    const lock = await client.query<{ acquired: boolean }>(
      "select pg_try_advisory_lock(hashtextextended($1, 0)) as acquired", [key],
    );
    if (!lock.rows[0]?.acquired) return { acquired: false };
    const result = await callback();
    if (lost) throw new Error("The public capture lock connection was lost.");
    const release = await client.query<{ released: boolean }>(
      "select pg_advisory_unlock(hashtextextended($1, 0)) as released", [key],
    );
    if (!release.rows[0]?.released) throw new Error("The public capture lock was lost before completion.");
    return { acquired: true, result };
  } finally {
    await client.end();
  }
}
