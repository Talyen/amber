import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { gunzipSync, gzipSync } from "node:zlib";
import { Client } from "pg";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";
import { isSplitBasisSignal, readDoltSplitCsv } from "./valuation-research-split-csv.ts";
import { saveHoldingFile } from "./valuation-research-public-holding-sources.ts";

const dataset = "post-no-preference/stocks";
const dolt = "https://www.dolthub.com";
const revisionPattern = /^[0-9a-v]{32}$/;
const queryUrl = `${dolt}/api/v1alpha1/${dataset}/master?${new URLSearchParams({ q: "SELECT commit_hash FROM dolt_log LIMIT 1" })}`;
const csvUrl = (revision: string) => `${dolt}/csv/${dataset}/${revision}/split`;
const inputLimit = 2 * 1024 * 1024;

export type SplitSnapshot = {
  schemaVersion: 1; revision: string; observedAt: string; source: string; csvSha256: string;
  rows: number; basisSignals: number; latestEffectiveDate: string;
};

function summarize(rows: ReturnType<typeof readDoltSplitCsv>) {
  return { rows: rows.length, basisSignals: rows.filter(isSplitBasisSignal).length,
    latestEffectiveDate: rows.map(({ ex_date }) => ex_date).sort().at(-1)! };
}

function saveOnce(directory: string, filename: string, value: unknown) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  try {
    saveHoldingFile(directory, filename, value);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

function verifiedSnapshot(revision: string, receiptBytes: Buffer, bytes: Buffer, observedBy: number) {
  assert.match(revision, revisionPattern);
  const snapshot = JSON.parse(receiptBytes.toString("utf8")) as SplitSnapshot;
  assert.equal(snapshot.schemaVersion, 1);
  assert.equal(snapshot.revision, revision);
  assert.equal(snapshot.source, csvUrl(revision));
  assert.match(snapshot.csvSha256, /^[a-f0-9]{64}$/);
  const observed = new Date(snapshot.observedAt);
  assert.ok(Number.isFinite(observed.getTime()) && observed.toISOString() === snapshot.observedAt && observed.getTime() <= observedBy,
    "The split source must carry a valid observation at or before the review cutoff.");
  assert.ok(bytes.length > 0 && bytes.length <= inputLimit);
  assert.equal(sha256(bytes), snapshot.csvSha256);
  const splitRows = readDoltSplitCsv(bytes);
  const counts = summarize(splitRows);
  assert.deepEqual({ rows: snapshot.rows, basisSignals: snapshot.basisSignals, latestEffectiveDate: snapshot.latestEffectiveDate }, counts);
  return { snapshot, snapshotSha256: sha256(receiptBytes), splitRows };
}

export function readMarketSplitSnapshot(root: string, revision: string, observedBy = Date.now()) {
  assert.match(revision, revisionPattern);
  const receipt = readFileSync(join(root, "snapshots", revision + ".json"));
  const { csvSha256 } = JSON.parse(receipt.toString("utf8")) as SplitSnapshot;
  assert.match(csvSha256, /^[a-f0-9]{64}$/);
  const pin = JSON.parse(readFileSync(join(root, "objects", csvSha256 + ".json"), "utf8"));
  return verifiedSnapshot(revision, receipt, Buffer.from(pin.csvBase64, "base64"), observedBy);
}

export function latestMarketSplitSnapshot(root: string, observedBy: number) {
  const directory = join(root, "snapshots");
  if (!existsSync(directory)) return null;
  const candidates = readdirSync(directory).filter((name) => name.endsWith(".json") && revisionPattern.test(name.slice(0, -5)))
    .map((name) => {
      const { observedAt } = JSON.parse(readFileSync(join(directory, name), "utf8")) as SplitSnapshot;
      assert.ok(Number.isFinite(Date.parse(observedAt)), "Invalid split snapshot observation time.");
      return { name, observedAt: Date.parse(observedAt) };
    }).filter(({ observedAt }) => observedAt <= observedBy).sort((a, b) => b.observedAt - a.observedAt || a.name.localeCompare(b.name));
  return candidates.length ? readMarketSplitSnapshot(root, candidates[0].name.slice(0, -5), observedBy) : null;
}

// DoltHub sometimes stalls or returns a server error. Both sources are read-only, so ask again before losing the day's snapshot.
export async function downloadSplitSource(url: string, retryDelays: readonly number[] = [5_000, 15_000]) {
  for (let attempt = 0; ; attempt++) {
    let failure: Error;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(25_000) });
      if (response.ok) {
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length && bytes.length <= inputLimit) return bytes;
        failure = new Error("Unexpected split source response size.");
        attempt = retryDelays.length;
      } else {
        await response.body?.cancel();
        failure = new Error(`DoltHub HTTP ${response.status} while retrieving split evidence.`);
        if (response.status !== 408 && response.status !== 429 && response.status < 500) attempt = retryDelays.length;
      }
    } catch (error) {
      failure = new Error(`DoltHub request failed while retrieving split evidence: ${error instanceof Error ? error.message : error}`,
        { cause: error });
    }
    if (attempt >= retryDelays.length) throw failure;
    console.error(`${failure.message} Retrying (${attempt + 1} of ${retryDelays.length}).`);
    await sleep(retryDelays[attempt]);
  }
}

async function currentRevision() {
  const response = JSON.parse((await downloadSplitSource(queryUrl)).toString("utf8"));
  assert.equal(response.query_execution_status, "Success");
  assert.equal(response.repository_owner, "post-no-preference");
  assert.equal(response.repository_name, "stocks");
  assert.equal(response.rows.length, 1);
  const revision = response.rows[0].commit_hash as string;
  assert.match(revision, revisionPattern);
  return revision;
}

async function fetchSnapshot(revision: string) {
  const source = csvUrl(revision);
  const bytes = await downloadSplitSource(source);
  const snapshot: SplitSnapshot = { schemaVersion: 1, revision, observedAt: new Date().toISOString(), source,
    csvSha256: sha256(bytes), ...summarize(readDoltSplitCsv(bytes)) };
  return { snapshot, bytes };
}

async function collect(root: string) {
  const revision = await currentRevision();
  let status = "already-archived";
  if (!existsSync(join(root, "snapshots", revision + ".json"))) {
    const { snapshot, bytes } = await fetchSnapshot(revision);
    saveOnce(join(root, "objects"), snapshot.csvSha256 + ".json", { csvBase64: bytes.toString("base64") });
    saveOnce(join(root, "snapshots"), revision + ".json", snapshot);
    const verified = readMarketSplitSnapshot(root, revision);
    assert.equal(verified.snapshot.csvSha256, snapshot.csvSha256);
    status = "archived";
  }
  const { snapshot, snapshotSha256 } = readMarketSplitSnapshot(root, revision);
  console.log(encode({ status, ...snapshot, snapshotSha256 }).trimEnd());
}

function privateArchive() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is required for hosted split snapshots.");
  return new Client({ connectionString, connectionTimeoutMillis: 20_000, query_timeout: 60_000 });
}

async function readHostedSnapshot(client: Client, observedBy: number, revision?: string) {
  assert.ok(Number.isFinite(observedBy));
  if (revision !== undefined) assert.match(revision, revisionPattern);
  const row = (await client.query<{ revision: string; observed_at: Date; receipt: Buffer; receipt_sha256: string;
    csv_sha256: string; gzip_base64: string; gzip_sha256: string }>(`
      select s.*, o.gzip_base64, o.gzip_sha256 from valuation_research_split_snapshots s
      join valuation_research_source_objects o on o.source_sha256 = s.csv_sha256
      where s.observed_at <= $1::timestamptz and ($2::text is null or s.revision = $2)
      order by s.observed_at desc, s.revision limit 1`, [new Date(observedBy).toISOString(), revision ?? null])).rows[0];
  if (!row) return null;
  const compressed = Buffer.from(row.gzip_base64, "base64");
  assert.equal(sha256(compressed), row.gzip_sha256);
  const bytes = gunzipSync(compressed, { maxOutputLength: inputLimit });
  const checked = verifiedSnapshot(row.revision, row.receipt, bytes, observedBy);
  assert.equal(checked.snapshot.csvSha256, row.csv_sha256);
  assert.equal(checked.snapshotSha256, row.receipt_sha256);
  assert.equal(checked.snapshot.observedAt, row.observed_at.toISOString());
  return checked;
}

export async function latestHostedMarketSplitSnapshot(observedBy: number) {
  const client = privateArchive();
  try {
    await client.connect();
    return await readHostedSnapshot(client, observedBy);
  } finally { await client.end(); }
}

export async function saveHostedMarketSplitSnapshot(snapshot: SplitSnapshot, bytes: Buffer, observedBy = Date.now()) {
  const receipt = Buffer.from(encode(snapshot));
  const verified = verifiedSnapshot(snapshot.revision, receipt, bytes, observedBy);
  const compressed = gzipSync(bytes);
  const client = privateArchive();
  try {
    await client.connect();
    await client.query("begin");
    await client.query(`insert into valuation_research_source_objects (source_sha256, gzip_sha256, gzip_base64)
      values ($1, $2, $3) on conflict do nothing`, [snapshot.csvSha256, sha256(compressed), compressed.toString("base64")]);
    const saved = await client.query(`insert into valuation_research_split_snapshots
      (revision, csv_sha256, observed_at, receipt, receipt_sha256) values ($1, $2, $3, $4, $5)
      on conflict do nothing`, [snapshot.revision, snapshot.csvSha256, snapshot.observedAt, receipt, verified.snapshotSha256]);
    const archived = await readHostedSnapshot(client, observedBy, snapshot.revision);
    assert.ok(archived && archived.snapshot.csvSha256 === snapshot.csvSha256, "The split revision conflicts with its archived source.");
    await client.query("commit");
    return { status: saved.rowCount ? "archived" : "already-archived", ...archived.snapshot, snapshotSha256: archived.snapshotSha256 };
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally { await client.end(); }
}

async function collectHosted() {
  const revision = await currentRevision();
  const client = privateArchive();
  try {
    await client.connect();
    const existing = await readHostedSnapshot(client, Date.now(), revision);
    if (existing) return { status: "already-archived", ...existing.snapshot, snapshotSha256: existing.snapshotSha256 };
  } finally { await client.end(); }
  const { snapshot, bytes } = await fetchSnapshot(revision);
  return saveHostedMarketSplitSnapshot(snapshot, bytes);
}

async function verifyHosted() {
  const client = privateArchive();
  try {
    await client.connect();
    const { rows } = await client.query<{ ready: boolean }>(`select
      has_table_privilege(current_user, to_regclass('public.valuation_research_split_snapshots'), 'SELECT')
      and has_table_privilege(current_user, to_regclass('public.valuation_research_split_snapshots'), 'INSERT')
      and has_table_privilege(current_user, to_regclass('public.valuation_research_source_objects'), 'SELECT')
      and has_table_privilege(current_user, to_regclass('public.valuation_research_source_objects'), 'INSERT') as ready`);
    assert.equal(rows[0]?.ready, true, "Hosted split snapshot read/write access is unavailable.");
    const latest = await readHostedSnapshot(client, Date.now());
    return { status: "verified", latest: latest?.snapshot ?? null };
  } finally { await client.end(); }
}

if (import.meta.main) {
  const [command, directory, revision] = process.argv.slice(2);
  try {
    if (command === "hosted-collect" || command === "hosted-verify") {
      assert.ok(!directory && !revision);
      console.log(encode(command === "hosted-collect" ? await collectHosted() : await verifyHosted()).trimEnd());
    } else {
      assert.ok(directory && ((command === "collect" && !revision) || (command === "replay" && revision)),
        "Use collect SPLIT_ARCHIVE, replay SPLIT_ARCHIVE REVISION, hosted-collect or hosted-verify.");
      const root = resolve(directory);
      if (command === "collect") await collect(root);
      else {
        const { snapshot, snapshotSha256 } = readMarketSplitSnapshot(root, revision);
        console.log(encode({ status: "verified", ...snapshot, snapshotSha256 }).trimEnd());
      }
    }
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    console.error(typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? `Hosted split archive failed (SQLSTATE ${code}).` :
      error instanceof Error ? error.message : "Split archive failed.");
    process.exitCode = 1;
  }
}
