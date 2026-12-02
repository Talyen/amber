import assert from "node:assert/strict";
import { gunzipSync, gzipSync } from "node:zlib";
import { Client } from "pg";
import { exchangeDate } from "../src/lib/market-price.ts";
import { sha256 } from "./valuation-research-engine-archive.ts";
import { readDelistingNotices } from "./valuation-research-delisting-notices.ts";
import { isDate } from "./valuation-research-time.ts";

type Receipt = ReturnType<typeof readDelistingNotices>;
export type DelistingLead = Receipt["notices"][number] & { indexDate: string; sourceSha256: string;
  recordedAt: string; sourceVerifiedAt: string | null; evidence: "replayed-original-index" | "original-index-not-retained" };
export type DelistingEvidence = { leads: DelistingLead[]; archivedIndexRows: number; originalIndexRows: number };
const maximumRaw = 32 * 1024 * 1024;
const maximumCompressed = 6 * 1024 * 1024;

function database() {
  assert.ok(process.env.DATABASE_URL, "DATABASE_URL is required for delisting source custody.");
  return new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 20_000, query_timeout: 60_000 });
}
function unpack(row: { source_sha256: string; gzip_sha256: string; gzip_base64: string }) {
  const compressed = Buffer.from(row.gzip_base64, "base64");
  assert.ok(compressed.length > 0 && compressed.length <= maximumCompressed);
  assert.equal(sha256(compressed), row.gzip_sha256, "Delisting source compression digest changed.");
  const bytes = gunzipSync(compressed, { maxOutputLength: maximumRaw });
  assert.equal(sha256(bytes), row.source_sha256, "Delisting source digest changed.");
  return bytes;
}

export async function saveHostedDelistingIndex(receipt: Receipt, raw: Buffer) {
  assert.ok(Buffer.isBuffer(raw) && raw.length > 0 && raw.length <= maximumRaw);
  assert.deepEqual(readDelistingNotices(receipt.indexDate, raw), receipt);
  const compressed = gzipSync(raw);
  assert.ok(compressed.length <= maximumCompressed, "SEC index exceeds the bounded archive transport size.");
  const client = database();
  try {
    await client.connect();
    await client.query("begin");
    await client.query(`insert into valuation_research_source_objects (source_sha256, gzip_sha256, gzip_base64)
      values ($1, $2, $3) on conflict (source_sha256) do nothing`,
    [receipt.sourceSha256, sha256(compressed), compressed.toString("base64")]);
    const object = (await client.query<{ source_sha256: string; gzip_sha256: string; gzip_base64: string }>(
      "select source_sha256, gzip_sha256, gzip_base64 from valuation_research_source_objects where source_sha256 = $1", [receipt.sourceSha256])).rows[0];
    assert.ok(object && unpack(object).equals(raw), "The archived SEC index conflicts with its original bytes.");
    await client.query(`insert into valuation_research_delisting_indexes (index_date, source_sha256, notices)
      values ($1::date, $2, $3::jsonb) on conflict (index_date, source_sha256) do nothing`,
    [receipt.indexDate, receipt.sourceSha256, JSON.stringify(receipt.notices)]);
    const existing = (await client.query<{ notices: Receipt["notices"] }>(
      "select notices from valuation_research_delisting_indexes where index_date = $1::date and source_sha256 = $2",
      [receipt.indexDate, receipt.sourceSha256])).rows[0];
    assert.ok(existing, "The stored SEC index is missing.");
    assert.deepEqual(existing.notices, receipt.notices, "The stored Form 25 rows do not replay from their SEC index.");
    await client.query(`insert into valuation_research_delisting_index_sources (index_date, source_sha256, notices_sha256)
      select index_date, source_sha256, encode(sha256(convert_to(notices::text, 'UTF8')), 'hex')
      from valuation_research_delisting_indexes where index_date = $1::date and source_sha256 = $2
      on conflict (index_date, source_sha256) do nothing`, [receipt.indexDate, receipt.sourceSha256]);
    const match = (await client.query<{ valid: boolean }>(`select s.notices_sha256 =
      encode(sha256(convert_to(i.notices::text, 'UTF8')), 'hex') as valid from valuation_research_delisting_index_sources s
      join valuation_research_delisting_indexes i using (index_date, source_sha256)
      where s.index_date = $1::date and s.source_sha256 = $2`, [receipt.indexDate, receipt.sourceSha256])).rows[0];
    assert.ok(match?.valid, "The retained SEC notice digest changed.");
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally { await client.end(); }
}

export async function verifiedHostedDelistingDates(from: string, through: string) {
  assert.ok(isDate(from) && isDate(through) && from <= through);
  const client = database();
  try {
    await client.connect();
    const result = await client.query<{ index_date: string }>(`select distinct index_date::text as index_date
      from valuation_research_delisting_index_sources where index_date between $1::date and $2::date`, [from, through]);
    return new Set(result.rows.map(({ index_date }) => index_date));
  } finally { await client.end(); }
}

export async function loadHostedDelistingEvidence(from: string, through: string, observedBy: number,
  issuerIds: readonly string[]): Promise<DelistingEvidence> {
  assert.ok(isDate(from) && isDate(through) && from <= through && Number.isFinite(observedBy) && through <= exchangeDate(observedBy));
  assert.ok(issuerIds.every((issuer) => /^\d{10}$/.test(issuer)));
  const observed = new Date(observedBy).toISOString();
  const client = database();
  try {
    await client.connect();
    await client.query("begin transaction isolation level repeatable read read only");
    const counts = (await client.query<{ archived: number; original: number; changed: number }>(`select count(*)::int as archived,
      count(*) filter (where s.verified_at <= $3::timestamptz)::int as original,
      count(*) filter (where s.verified_at <= $3::timestamptz and (o.source_sha256 is null or s.notices_sha256 <>
        encode(sha256(convert_to(i.notices::text, 'UTF8')), 'hex')))::int as changed
      from valuation_research_delisting_indexes i left join valuation_research_delisting_index_sources s
        on s.index_date = i.index_date and s.source_sha256 = i.source_sha256
      left join valuation_research_source_objects o on o.source_sha256 = s.source_sha256
      where i.index_date between $1::date and $2::date and i.recorded_at <= $3::timestamptz`, [from, through, observed])).rows[0];
    assert.equal(counts.changed, 0, "Retained SEC notice evidence is missing or changed.");
    if (!issuerIds.length) {
      await client.query("commit");
      return { leads: [], archivedIndexRows: counts.archived, originalIndexRows: counts.original };
    }
    const rows = (await client.query<{ index_date: string; source_sha256: string; notices: Receipt["notices"];
      recorded_at: Date; verified_at: Date | null }>(
      `select i.index_date::text, i.source_sha256, i.notices, i.recorded_at,
        case when s.verified_at <= $3::timestamptz then s.verified_at end as verified_at
      from valuation_research_delisting_indexes i
      left join valuation_research_delisting_index_sources s on s.index_date = i.index_date and s.source_sha256 = i.source_sha256
      where i.index_date between $1::date and $2::date and i.recorded_at <= $3::timestamptz
        and exists (select 1 from jsonb_array_elements(i.notices) n where n->>'issuerId' = any($4::text[]))
      order by i.index_date, i.source_sha256`, [from, through, observed, [...new Set(issuerIds)]])).rows;
    const wanted = new Set(issuerIds);
    const leads: DelistingLead[] = [];
    for (const row of rows) {
      if (row.verified_at) {
        // Fetch one original index at a time so long-lived portfolios cannot
        // force every compressed SEC response into memory simultaneously.
        const source = (await client.query<{ source_sha256: string; gzip_sha256: string; gzip_base64: string }>(
          "select source_sha256, gzip_sha256, gzip_base64 from valuation_research_source_objects where source_sha256 = $1",
          [row.source_sha256])).rows[0];
        assert.ok(source, "A verified SEC index source is missing.");
        const raw = unpack(source);
        const replayed = readDelistingNotices(row.index_date, raw);
        assert.deepEqual(replayed.notices, row.notices, "SEC index notices failed replay.");
      }
      assert.ok(Array.isArray(row.notices));
      for (const notice of row.notices) {
        if (!wanted.has(notice.issuerId)) continue;
        assert.ok(/^\d{10}$/.test(notice.issuerId) && isDate(notice.filedDate) && notice.filedDate <= row.index_date &&
          ["25", "25/A", "25-NSE", "25-NSE/A"].includes(notice.form) &&
          /^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/\d+\/\d{10}-\d{2}-\d{6}\.txt$/.test(notice.filingUrl),
        "Invalid archived SEC delisting notice.");
        leads.push({ ...notice, indexDate: row.index_date, sourceSha256: row.source_sha256,
          recordedAt: row.recorded_at.toISOString(), sourceVerifiedAt: row.verified_at?.toISOString() ?? null,
          evidence: row.verified_at ? "replayed-original-index" : "original-index-not-retained" });
      }
    }
    await client.query("commit");
    return { leads, archivedIndexRows: counts.archived, originalIndexRows: counts.original };
  } finally { await client.end(); }
}

export async function verifyHostedDelistingAccess() {
  const client = database();
  try {
    await client.connect();
    const { rows: [row] } = await client.query<{ allowed: boolean }>(`select
      has_table_privilege(current_user,to_regclass('public.valuation_research_delisting_indexes'),'SELECT') and
      has_table_privilege(current_user,to_regclass('public.valuation_research_delisting_indexes'),'INSERT') and
      has_table_privilege(current_user,to_regclass('public.valuation_research_delisting_index_sources'),'SELECT') and
      has_table_privilege(current_user,to_regclass('public.valuation_research_delisting_index_sources'),'INSERT') and
      has_table_privilege(current_user,to_regclass('public.valuation_research_source_objects'),'SELECT') and
      has_table_privilege(current_user,to_regclass('public.valuation_research_source_objects'),'INSERT') as allowed`);
    assert.ok(row?.allowed, "Delisting source custody requires SELECT and INSERT on its archive tables.");
  } finally { await client.end(); }
}
