import assert from "node:assert/strict";
import { gunzipSync, gzipSync } from "node:zlib";
import { Client } from "pg";
import { sha256 } from "./valuation-research-engine-archive.ts";

const limit = 4 * 1024 * 1024;

function database() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is required for private research source custody.");
  return new Client({ connectionString, connectionTimeoutMillis: 20_000, query_timeout: 60_000 });
}

async function readStoredSource(client: Client, hash: string) {
  assert.match(hash, /^[a-f0-9]{64}$/);
  const row = (await client.query<{ gzip_sha256: string; gzip_base64: string }>(
    `select gzip_sha256, gzip_base64 from valuation_research_source_objects where source_sha256 = $1`, [hash])).rows[0];
  assert.ok(row, "The private research source was not retained.");
  const retained = Buffer.from(row.gzip_base64, "base64");
  assert.equal(sha256(retained), row.gzip_sha256);
  const raw = gunzipSync(retained, { maxOutputLength: limit });
  assert.ok(raw.length && raw.length <= limit);
  assert.equal(sha256(raw), hash, "Retained research source does not match its digest.");
  return raw;
}

export async function loadHostedSource(hash: string) {
  const client = database();
  try {
    await client.connect();
    return await readStoredSource(client, hash);
  } finally { await client.end(); }
}

export async function saveHostedSource(raw: Buffer) {
  assert.ok(raw.length && raw.length <= limit);
  const hash = sha256(raw), compressed = gzipSync(raw);
  const client = database();
  try {
    await client.connect();
    await client.query(`insert into valuation_research_source_objects (source_sha256, gzip_sha256, gzip_base64)
      values ($1, $2, $3) on conflict (source_sha256) do nothing`, [hash, sha256(compressed), compressed.toString("base64")]);
    assert.deepEqual(await readStoredSource(client, hash), raw, "Retained research source does not match.");
    return hash;
  } finally { await client.end(); }
}
