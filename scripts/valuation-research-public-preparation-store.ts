import { createHash } from "node:crypto";
import { Client } from "pg";
import { InvalidStoredResearchEvidence } from "./valuation-research-evidence-error.ts";
import { validateHostedPublicPreparation } from "./valuation-research-public-hosted-bundle.ts";

const maximumPayloadBytes = 64 * 1024 * 1024;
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

export async function saveHostedPublicPreparation(quarter: string, bytes: Buffer): Promise<HostedPreparationReceipt> {
  checkQuarter(quarter);
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > maximumPayloadBytes) {
    throw new Error("The hosted preparation must be a nonempty archive of at most 64 MiB.");
  }
  validateHostedPublicPreparation(quarter, bytes);
  const sha256 = digest(bytes);
  const client = database();
  try {
    await client.connect();
    const saved = await client.query<{ payload_sha256: string }>(
      `insert into valuation_research_hosted_preparations (quarter, payload_sha256, payload)
       values ($1, $2, $3)
       on conflict (quarter) do nothing
       returning payload_sha256`,
      [quarter, sha256, bytes],
    );
    if (saved.rowCount === 1) return { sha256, status: "stored" };
    const current = await client.query<{ payload_sha256: string }>(
      "select payload_sha256 from valuation_research_hosted_preparations where quarter = $1",
      [quarter],
    );
    if (current.rows[0]?.payload_sha256 !== sha256) {
      throw new Error("The hosted preparation conflicts with the immutable archive for this quarter.");
    }
    return { sha256, status: "already-stored" };
  } finally {
    await client.end();
  }
}

export async function loadHostedPublicPreparation(quarter: string): Promise<StoredPreparation | null> {
  checkQuarter(quarter);
  const client = database();
  try {
    await client.connect();
    const result = await client.query<{ payload_sha256: string; payload: Buffer }>(
      "select payload_sha256, payload from valuation_research_hosted_preparations where quarter = $1",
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

export async function hostedPublicPreparationDigest(quarter: string): Promise<string | null> {
  checkQuarter(quarter);
  const client = database();
  try {
    await client.connect();
    const result = await client.query<{ payload_sha256: string }>(
      "select payload_sha256 from valuation_research_hosted_preparations where quarter = $1",
      [quarter],
    );
    return result.rows[0]?.payload_sha256 ?? null;
  } finally {
    await client.end();
  }
}

export async function verifyHostedPublicPreparationAccess(): Promise<void> {
  const client = database();
  try {
    await client.connect();
    const result = await client.query<{ can_read: boolean | null; can_insert: boolean | null }>(
      `select
         has_table_privilege(current_user, to_regclass('public.valuation_research_hosted_preparations'), 'SELECT') as can_read,
         has_table_privilege(current_user, to_regclass('public.valuation_research_hosted_preparations'), 'INSERT') as can_insert`,
    );
    if (!result.rows[0]?.can_read || !result.rows[0].can_insert) {
      throw new Error("Hosted preparation storage requires SELECT and INSERT access.");
    }
  } finally {
    await client.end();
  }
}
