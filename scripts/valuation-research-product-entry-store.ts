import assert from "node:assert/strict";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { Client } from "pg";
import { unpackResearchArchive } from "./valuation-research-archive-store.ts";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { reconcileProductEntryAttempts } from "./valuation-research-product-entry-reconciliation.ts";

type ReconcileInput = Parameters<typeof reconcileProductEntryAttempts>[0];
type Receipt = ReturnType<typeof reconcileProductEntryAttempts>["receipt"];
type Row = { quarter: string; revision_sha256: string; parent_sha256: string | null; decision_sha256: string;
  original_entry_sha256: string; payload: Buffer; source_sha256s: string[] };
const digestPattern = /^[a-f0-9]{64}$/;
const maxSourceBytes = 32 * 1024 * 1024;
const batchBytes = 8 * 1024 * 1024;
const transportLimit = 48 * 1024 * 1024;

function database() {
  assert.ok(process.env.DATABASE_URL, "DATABASE_URL is required for product entry custody.");
  return new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 20_000, query_timeout: 120_000 });
}

export async function verifyHostedProductEntryAccess() {
  const client = database();
  try {
    await client.connect();
    const row = (await client.query<{ entry_read: boolean; entry_insert: boolean; source_read: boolean;
      source_insert: boolean; archive_read: boolean; partial_read: boolean }>(`
      select has_table_privilege(current_user,to_regclass('public.valuation_research_product_entries'),'SELECT') as entry_read,
        has_table_privilege(current_user,to_regclass('public.valuation_research_product_entries'),'INSERT') as entry_insert,
        has_table_privilege(current_user,to_regclass('public.valuation_research_source_objects'),'SELECT') as source_read,
        has_table_privilege(current_user,to_regclass('public.valuation_research_source_objects'),'INSERT') as source_insert,
        has_table_privilege(current_user,to_regclass('public.valuation_research_archives'),'SELECT') as archive_read,
        has_table_privilege(current_user,to_regclass('public.valuation_research_partial_quotes'),'SELECT') as partial_read`)).rows[0];
    assert.ok(row?.entry_read && row.entry_insert && row.source_read && row.source_insert && row.archive_read && row.partial_read,
      "Hosted product entry archive read/write access is unavailable.");
  } finally { await client.end(); }
}

function retain(objects: Map<string, Buffer>, bytes: Buffer) {
  assert.ok(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= maxSourceBytes);
  const digest = sha256(bytes);
  const old = objects.get(digest);
  if (old) assert.deepEqual(old, bytes);
  else objects.set(digest, bytes);
  return digest;
}

function closure(input: ReconcileInput) {
  const objects = new Map<string, Buffer>();
  for (const bytes of [input.decisionManifest, input.frozenForecasts, input.frozenPortfolios, input.original, ...input.attempts]) {
    retain(objects, bytes);
  }
  for (const bytes of [input.original, ...input.attempts]) {
    const attempt = JSON.parse(bytes.toString("utf8")) as { quoteEvidenceSha256: string; unfilledEvidenceSha256: string | null };
    for (const digest of [attempt.quoteEvidenceSha256, attempt.unfilledEvidenceSha256]) {
      if (digest === null) continue;
      assert.match(digest, digestPattern);
      assert.equal(retain(objects, input.readObject(digest)), digest, "Product entry source digest changed.");
    }
    const quoteBytes = objects.get(attempt.quoteEvidenceSha256)!;
    const quote = JSON.parse(quoteBytes.toString("utf8")) as {
      observedAt: string; partialResearchQuotes?: { rosterSha256: string; attempts: { sha256: string; observedAt: string }[] };
    };
    if (quote.partialResearchQuotes) {
      assert.match(quote.partialResearchQuotes.rosterSha256, digestPattern);
      const seen = new Set<string>();
      for (const pin of quote.partialResearchQuotes.attempts) {
        assert.match(pin.sha256, digestPattern);
        assert.ok(!seen.has(pin.sha256), "The product quote snapshot repeats a partial source.");
        seen.add(pin.sha256);
        const raw = input.readObject(pin.sha256);
        assert.equal(retain(objects, raw), pin.sha256, "A partial product quote source changed.");
        const partial = JSON.parse(raw.toString("utf8")) as {
          schemaVersion: number; session: string; rosterSha256: string; observedAt: string;
          evidence: { responseBase64: string; responseSha256: string; receivedAt: string }[];
        };
        assert.equal(encode(partial), raw.toString("utf8"));
        assert.equal(partial.schemaVersion, 1);
        assert.equal(partial.session, input.quarter.entry.date);
        assert.equal(partial.rosterSha256, quote.partialResearchQuotes.rosterSha256);
        assert.equal(partial.observedAt, pin.observedAt);
        assert.ok(Number.isFinite(Date.parse(partial.observedAt)) && Date.parse(partial.observedAt) <= Date.parse(quote.observedAt));
        assert.ok(Array.isArray(partial.evidence) && partial.evidence.length >= 1 && partial.evidence.length <= 6);
        for (const source of partial.evidence) {
          const response = Buffer.from(source.responseBase64, "base64");
          assert.ok(response.length > 0 && response.length <= 65536 && response.toString("base64") === source.responseBase64);
          assert.equal(sha256(response), source.responseSha256, "A retained close response changed.");
          assert.ok(Date.parse(source.receivedAt) <= Date.parse(partial.observedAt));
        }
      }
    }
  }
  assert.ok(objects.size <= 10000);
  return objects;
}

async function verifyOriginalArchives(client: Client, input: ReconcileInput) {
  const quarter = input.quarter.id;
  const rows = (await client.query<{ stage: "decision" | "entry"; payload_sha256: string; payload_base64: string }>(
    `select stage,payload_sha256,payload_base64 from valuation_research_archives
     where cohort_key=$1 and stage in ('decision','entry')`, [quarter])).rows;
  assert.equal(rows.length, 2, "The original product decision and entry archives are required.");
  const folders = { store: "/amber-product-entry-check/objects-store", ledger: "/amber-product-entry-check/ledger" };
  const restored = new Map<string, Buffer>();
  for (const row of rows) {
    unpackResearchArchive(folders, quarter, row.stage, Buffer.from(row.payload_base64, "base64"), row.payload_sha256,
      (path, bytes) => {
        const previous = restored.get(path);
        if (previous) assert.deepEqual(bytes, previous);
        else restored.set(path, bytes);
      });
  }
  const path = (file: string) => join(folders.ledger, quarter, file);
  assert.deepEqual(restored.get(path("manifest.json")), input.decisionManifest, "The product decision differs from its archive.");
  assert.deepEqual(restored.get(path("forecasts.jsonl")), input.frozenForecasts, "The product forecasts differ from their archive.");
  assert.deepEqual(restored.get(path("portfolios.json")), input.frozenPortfolios, "The product portfolios differ from their archive.");
  assert.deepEqual(restored.get(path("entry.json")), input.original, "The original product entry differs from its archive.");
}

async function verifyPartialArchives(client: Client, input: ReconcileInput, objects: Map<string, Buffer>) {
  const pins = new Map<string, { rosterSha256: string; observedAt: string }>();
  for (const bytes of [input.original, ...input.attempts]) {
    const { quoteEvidenceSha256 } = JSON.parse(bytes.toString("utf8")) as { quoteEvidenceSha256: string };
    const quote = JSON.parse(objects.get(quoteEvidenceSha256)!.toString("utf8")) as {
      partialResearchQuotes?: { rosterSha256: string; attempts: { sha256: string; observedAt: string }[] };
    };
    if (!quote.partialResearchQuotes) continue;
    for (const pin of quote.partialResearchQuotes.attempts) {
      const expected: { rosterSha256: string; observedAt: string } = {
        rosterSha256: quote.partialResearchQuotes.rosterSha256, observedAt: pin.observedAt,
      };
      const prior = pins.get(pin.sha256);
      if (prior) assert.deepEqual(prior, expected);
      else pins.set(pin.sha256, expected);
    }
  }
  if (!pins.size) return;
  const rows = (await client.query<{ payload_sha256: string; roster_sha256: string; observed_at: Date; digest_matches: boolean }>(
    `select payload_sha256,roster_sha256,observed_at,encode(sha256(payload),'hex')=payload_sha256 as digest_matches
     from valuation_research_partial_quotes
     where session_date=$1 and payload_sha256=any($2::text[])`, [input.quarter.entry.date, [...pins.keys()]])).rows;
  assert.equal(rows.length, pins.size, "An original partial quote archive is missing.");
  for (const row of rows) {
    const expected = pins.get(row.payload_sha256);
    assert.ok(expected);
    assert.equal(row.roster_sha256, expected.rosterSha256);
    assert.equal(row.observed_at.toISOString(), expected.observedAt);
    assert.ok(row.digest_matches && sha256(objects.get(row.payload_sha256)!) === row.payload_sha256,
      "An original partial quote archive changed.");
  }
}

async function saveObjects(client: Client, objects: Map<string, Buffer>) {
  type SourceRow = { source_sha256: string; gzip_sha256: string; gzip_base64: string };
  let batch: SourceRow[] = [], size = 0;
  const flush = async () => {
    if (!batch.length) return;
    await client.query(`insert into valuation_research_source_objects (source_sha256,gzip_sha256,gzip_base64)
      select source_sha256,gzip_sha256,gzip_base64 from jsonb_to_recordset($1::jsonb)
      as src(source_sha256 text,gzip_sha256 text,gzip_base64 text) on conflict do nothing`, [JSON.stringify(batch)]);
    const rows = (await client.query<SourceRow>(`select source_sha256,gzip_sha256,gzip_base64
      from valuation_research_source_objects where source_sha256=any($1::text[])`,
    [batch.map(({ source_sha256 }) => source_sha256)])).rows;
    assert.equal(rows.length, batch.length, "A retained product entry source disappeared.");
    for (const row of rows) {
      const compressed = Buffer.from(row.gzip_base64, "base64");
      assert.equal(sha256(compressed), row.gzip_sha256);
      assert.deepEqual(gunzipSync(compressed, { maxOutputLength: maxSourceBytes }), objects.get(row.source_sha256),
        "Product entry source conflicts.");
    }
    batch = [];
    size = 0;
  };
  for (const [digest, bytes] of objects) {
    const compressed = gzipSync(bytes);
    const row = { source_sha256: digest, gzip_sha256: sha256(compressed), gzip_base64: compressed.toString("base64") };
    const rowSize = row.gzip_base64.length + 200;
    assert.ok(rowSize <= transportLimit, "A product entry source exceeds archive transport capacity.");
    if (batch.length && size + rowSize > batchBytes) await flush();
    batch.push(row);
    size += rowSize;
  }
  await flush();
}

function parseRow(row: Row) {
  assert.match(row.revision_sha256, digestPattern);
  assert.ok(row.payload.length > 0 && row.payload.length <= 16777216 && sha256(row.payload) === row.revision_sha256);
  const receipt = JSON.parse(row.payload.toString("utf8")) as Receipt;
  assert.equal(encode(receipt), row.payload.toString("utf8"));
  assert.equal(receipt.mode, "product-entry-reconciliation");
  assert.equal(receipt.quarter, row.quarter);
  assert.equal(receipt.decisionManifestSha256, row.decision_sha256);
  assert.equal(receipt.originalEntrySha256, row.original_entry_sha256);
  assert.ok(Array.isArray(row.source_sha256s) && row.source_sha256s.length >= 4 && row.source_sha256s.length <= 10000);
  assert.deepEqual([...new Set(row.source_sha256s)].sort(), row.source_sha256s);
  row.source_sha256s.forEach((digest) => assert.match(digest, digestPattern));
  return receipt;
}

async function productEntryChain(client: Client, quarter: string) {
  const rows = (await client.query<Row>(`select * from valuation_research_product_entries
    where quarter=$1 order by revision_sha256 limit 1001`, [quarter])).rows;
  assert.ok(rows.length <= 1000, "Too many product entry revisions.");
  const children = new Map<string | null, Row>();
  for (const row of rows) {
    assert.ok(!children.has(row.parent_sha256), "The product entry chain forks.");
    children.set(row.parent_sha256, row);
  }
  const chain: { row: Row; receipt: Receipt }[] = [];
  let parent: string | null = null;
  while (children.has(parent)) {
    const row: Row = children.get(parent)!;
    children.delete(parent);
    const receipt = parseRow(row);
    const previous = chain.at(-1)?.receipt;
    if (previous) {
      assert.equal(receipt.decisionManifestSha256, previous.decisionManifestSha256);
      assert.equal(receipt.originalEntrySha256, previous.originalEntrySha256);
      const attempts = new Set(receipt.sourceAttemptSha256);
      assert.ok(previous.sourceAttemptSha256.every((digest) => attempts.has(digest)) &&
        attempts.size > previous.sourceAttemptSha256.length, "The product entry chain loses or repeats evidence.");
      assert.ok(Date.parse(receipt.recordedAt) >= Date.parse(previous.recordedAt), "Product entry revisions reverse their observation clock.");
    } else {
      assert.deepEqual(receipt.sourceAttemptSha256, [receipt.originalEntrySha256]);
    }
    chain.push({ row, receipt });
    parent = row.revision_sha256;
  }
  assert.equal(children.size, 0, "The product entry chain is incomplete.");
  return chain;
}

export async function saveHostedProductEntryRevision(input: ReconcileInput, parentSha256: string | null) {
  if (parentSha256 !== null) assert.match(parentSha256, digestPattern);
  const reconciled = reconcileProductEntryAttempts(input);
  const { receipt, bytes, sha256: revisionSha256 } = reconciled;
  assert.notEqual(parentSha256, revisionSha256, "A product entry revision cannot supersede itself.");
  const objects = closure(input);
  const sources = [...objects.keys()].sort();
  if (parentSha256 !== null) {
    const parent = await loadHostedProductEntryRevision(receipt.quarter, parentSha256, input.observedBy);
    assert.ok(parent, "The parent product entry revision is missing.");
    assert.equal(parent.receipt.decisionManifestSha256, receipt.decisionManifestSha256);
    assert.equal(parent.receipt.originalEntrySha256, receipt.originalEntrySha256);
  }
  const client = database();
  try {
    await client.connect();
    await client.query("begin");
    await verifyOriginalArchives(client, input);
    await verifyPartialArchives(client, input, objects);
    if (parentSha256 === null) {
      assert.deepEqual(receipt.sourceAttemptSha256, [input.originalEntrySha256],
        "The original product entry revision cannot include later attempts.");
    } else {
      const parent = (await client.query<Row>(`select * from valuation_research_product_entries
        where quarter=$1 and revision_sha256=$2`, [receipt.quarter, parentSha256])).rows[0];
      assert.ok(parent, "The parent product entry revision is missing.");
      const prior = parseRow(parent);
      assert.equal(prior.decisionManifestSha256, receipt.decisionManifestSha256);
      assert.equal(prior.originalEntrySha256, receipt.originalEntrySha256);
      const attempted = new Set(receipt.sourceAttemptSha256);
      assert.ok(prior.sourceAttemptSha256.every((digest) => attempted.has(digest)) &&
        attempted.size > prior.sourceAttemptSha256.length, "A product entry revision must retain the previous attempts and add evidence.");
    }
    await saveObjects(client, objects);
    const saved = await client.query(`insert into valuation_research_product_entries
      (quarter,revision_sha256,parent_sha256,decision_sha256,original_entry_sha256,payload,source_sha256s)
      values ($1,$2,$3,$4,$5,$6,$7) on conflict do nothing returning revision_sha256`,
    [receipt.quarter, revisionSha256, parentSha256, receipt.decisionManifestSha256, receipt.originalEntrySha256, bytes, sources]);
    if (!saved.rowCount) {
      const old = (await client.query<Row>("select * from valuation_research_product_entries where quarter=$1 and revision_sha256=$2",
        [receipt.quarter, revisionSha256])).rows[0];
      assert.ok(old, "The product entry parent already has a different successor.");
      parseRow(old);
      assert.equal(old.parent_sha256, parentSha256);
      assert.deepEqual(old.payload, bytes);
      assert.deepEqual(old.source_sha256s, sources);
    }
    await client.query("commit");
    return { status: saved.rowCount ? "stored" as const : "already-stored" as const, sha256: revisionSha256, receipt };
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally { await client.end(); }
}

export async function loadHostedProductEntryRevision(quarter: string, revisionSha256: string, observedBy = Date.now()) {
  assert.match(quarter, /^\d{4}q[1-4]$/);
  assert.match(revisionSha256, digestPattern);
  const client = database();
  try {
    await client.connect();
    const row = (await client.query<Row>("select * from valuation_research_product_entries where quarter=$1 and revision_sha256=$2",
      [quarter, revisionSha256])).rows[0];
    if (!row) return null;
    const receipt = parseRow(row);
    const chain = await productEntryChain(client, quarter);
    const index = chain.findIndex(({ row }) => row.revision_sha256 === revisionSha256);
    assert.ok(index >= 0, "The product entry revision is not in its original chain.");
    const ancestry = [receipt.originalEntrySha256, ...chain.slice(0, index).map(({ row }) => row.revision_sha256)];
    const objects = new Map<string, Buffer>();
    let total = 0;
    const sizes = (await client.query<{ source_sha256: string; size: number }>(
      `select source_sha256,octet_length(gzip_base64)::int as size
       from valuation_research_source_objects where source_sha256=any($1::text[]) order by source_sha256`,
    [row.source_sha256s])).rows;
    assert.equal(sizes.length, row.source_sha256s.length, "A product entry source object is missing.");
    let batch: string[] = [], size = 0;
    const load = async () => {
      if (!batch.length) return;
      const rows = (await client.query<{ source_sha256: string; gzip_sha256: string; gzip_base64: string }>(
        `select source_sha256,gzip_sha256,gzip_base64 from valuation_research_source_objects
         where source_sha256=any($1::text[])`, [batch])).rows;
      assert.equal(rows.length, batch.length, "A product entry source object disappeared.");
      for (const source of rows) {
        const compressed = Buffer.from(source.gzip_base64, "base64");
        assert.equal(sha256(compressed), source.gzip_sha256);
        const bytes = gunzipSync(compressed, { maxOutputLength: maxSourceBytes });
        assert.ok(bytes.length > 0 && (total += bytes.length) <= 512 * 1024 * 1024);
        assert.equal(sha256(bytes), source.source_sha256, "A product entry source object changed.");
        objects.set(source.source_sha256, bytes);
      }
      batch = [];
      size = 0;
    };
    for (const source of sizes) {
      assert.ok(source.size <= transportLimit, "A product entry source exceeds archive transport capacity.");
      if (batch.length && size + source.size > batchBytes) await load();
      batch.push(source.source_sha256);
      size += source.size;
    }
    await load();
    const get = (digest: string) => { const bytes = objects.get(digest); assert.ok(bytes, "A product entry source is missing."); return bytes; };
    const decisionManifest = get(receipt.decisionManifestSha256);
    const decision = JSON.parse(decisionManifest.toString("utf8")) as {
      artifacts: { forecasts: string; portfolios: string };
    };
    const input: ReconcileInput = { quarter: { id: quarter, decision: receipt.decision, entry: receipt.entry },
      decisionManifestSha256: receipt.decisionManifestSha256, decisionManifest,
      frozenForecasts: get(decision.artifacts.forecasts), frozenPortfolios: get(decision.artifacts.portfolios),
      originalEntrySha256: receipt.originalEntrySha256, original: get(receipt.originalEntrySha256),
      attempts: receipt.sourceAttemptSha256.filter((digest) => digest !== receipt.originalEntrySha256).map(get),
      readObject: get, observedBy };
    const replay = reconcileProductEntryAttempts(input);
    assert.deepEqual(replay.bytes, row.payload, "The archived product entry revision does not replay.");
    assert.deepEqual([...closure(input).keys()].sort(), row.source_sha256s, "Product entry source closure changed.");
    await verifyOriginalArchives(client, input);
    await verifyPartialArchives(client, input, objects);
    return { ...replay, parentSha256: row.parent_sha256, ancestry, input };
  } finally { await client.end(); }
}

/** Return the current verified chain head, including its source-checked inputs. */
export async function loadHostedProductEntryHead(quarter: string, observedBy = Date.now()) {
  assert.match(quarter, /^\d{4}q[1-4]$/);
  const client = database();
  let head: string | undefined;
  try {
    await client.connect();
    head = (await productEntryChain(client, quarter)).at(-1)?.row.revision_sha256;
  } finally { await client.end(); }
  return head ? loadHostedProductEntryRevision(quarter, head, observedBy) : null;
}

/** One metadata-only entry pin per cohort as of the review cutoff. */
export async function listHostedProductReviewEntryPins(throughQuarter: string, observedBy: number) {
  assert.match(throughQuarter, /^\d{4}q[1-4]$/);
  const client = database();
  try {
    await client.connect();
    const { rows } = await client.query<{ quarter: string; revision_sha256: string }>(`
      select entry.quarter, entry.revision_sha256 from valuation_research_product_entries entry
      where entry.quarter <= $1 and entry.recorded_at <= $2 and not exists (
        select 1 from valuation_research_product_entries child where child.quarter = entry.quarter
          and child.parent_sha256 = entry.revision_sha256 and child.recorded_at <= $2
      ) order by entry.quarter`, [throughQuarter, new Date(observedBy).toISOString()]);
    assert.equal(new Set(rows.map(({ quarter }) => quarter)).size, rows.length, "Product entry review pins contain a fork.");
    return rows.map(({ quarter, revision_sha256 }) => {
      assert.match(quarter, /^\d{4}q[1-4]$/);
      assert.match(revision_sha256, digestPattern);
      return { quarter, sha256: revision_sha256 };
    });
  } finally { await client.end(); }
}
