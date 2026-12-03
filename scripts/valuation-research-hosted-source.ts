import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { Client } from "pg";
import { sha256 } from "./valuation-research-engine-archive.ts";

const limit = 4 * 1024 * 1024;

function cachePath(hash: string) {
  assert.match(hash, /^[a-f0-9]{64}$/);
  const root = process.env.AMBER_RESEARCH_ARCHIVE_CACHE ?? join(homedir(), ".cache", "amber", "research-sources");
  return { root, path: join(root, hash) };
}

async function readCache(hash: string) {
  const { path } = cachePath(hash);
  try {
    const raw = await readFile(path);
    return raw.length > 0 && raw.length <= limit && sha256(raw) === hash ? raw : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

export async function cacheHostedSource(raw: Buffer) {
  assert.ok(raw.length && raw.length <= limit);
  const hash = sha256(raw);
  const { root, path } = cachePath(hash);
  if (await readCache(hash)) return hash;
  await mkdir(root, { recursive: true, mode: 0o700 });
  const pending = join(root, `.${hash}.${randomUUID()}`);
  try {
    await writeFile(pending, raw, { flag: "wx", mode: 0o600 });
    await rename(pending, path);
  } finally {
    await rm(pending, { force: true });
  }
  return hash;
}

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

export async function verifyHostedSourceDigests(
  client: Client, expected: ReadonlyMap<string, string>, verifyDifferentCompression: (hash: string) => Promise<void>,
) {
  const { rows } = await client.query<{ source_sha256: string; declared: string; actual: string }>(`
    select source_sha256, gzip_sha256 as declared, encode(sha256(decode(gzip_base64, 'base64')), 'hex') as actual
    from valuation_research_source_objects where source_sha256 = any($1::text[])`, [[...expected.keys()]]);
  assert.equal(rows.length, expected.size, "A private research source was not retained.");
  for (const stored of rows) {
    assert.equal(stored.actual, stored.declared, "Retained compressed research source does not match its digest.");
    if (stored.actual !== expected.get(stored.source_sha256)) {
      await verifyDifferentCompression(stored.source_sha256);
    }
  }
}

export async function withHostedSources<T>(work: (store: {
  load(hash: string): Promise<Buffer>;
  save(raw: Buffer): Promise<string>;
}) => Promise<T>) {
  const mode = process.env.AMBER_RESEARCH_ARCHIVE_MODE ?? "cache";
  assert.ok(["cache", "offline", "local", "remote"].includes(mode), "Invalid research archive access mode.");
  if (mode === "local") {
    assert.ok(process.env.AMBER_RESEARCH_ARCHIVE_CACHE, "Local research archive mode requires AMBER_RESEARCH_ARCHIVE_CACHE.");
  }
  let client: Client | undefined;
  let connected: Promise<Client> | undefined;
  function hosted() {
    if (mode === "offline") throw new Error("The research archive is in offline mode.");
    if (mode === "local") throw new Error("The research archive is in local mode.");
    if (!connected) {
      const opened = database();
      client = opened;
      connected = opened.connect().then(() => opened);
    }
    return connected;
  }
  try {
    return await work({
      load: async (hash) => {
        assert.match(hash, /^[a-f0-9]{64}$/);
        if (mode !== "remote") {
          const cached = await readCache(hash);
          if (cached) return cached;
          if (mode === "offline" || mode === "local") throw new Error(`Missing or invalid cached research object ${hash}`);
        }
        const raw = await readStoredSource(await hosted(), hash);
        if (mode === "cache") await cacheHostedSource(raw);
        return raw;
      },
      save: async (raw) => {
        assert.ok(raw.length && raw.length <= limit);
        if (mode === "local") return cacheHostedSource(raw);
        const db = await hosted();
        const hash = sha256(raw), compressed = gzipSync(raw);
        const compressedHash = sha256(compressed);
        await db.query(`insert into valuation_research_source_objects (source_sha256, gzip_sha256, gzip_base64)
          values ($1, $2, $3) on conflict (source_sha256) do nothing`, [hash, compressedHash, compressed.toString("base64")]);
        await verifyHostedSourceDigests(db, new Map([[hash, compressedHash]]), async (storedHash) => {
          assert.deepEqual(await readStoredSource(db, storedHash), raw, "Retained research source does not match.");
        });
        if (mode === "cache") await cacheHostedSource(raw);
        return hash;
      },
    });
  } finally { await client?.end(); }
}

export async function restoreHostedSourceFiles(entries: { path: string; digest: string }[]) {
  const destinations = new Map<string, string>();
  for (const { path, digest } of entries) {
    const existing = destinations.get(path);
    assert.ok(existing === undefined || existing === digest, `Conflicting archive digests for ${path}.`);
    destinations.set(path, digest);
  }
  const byDigest = Map.groupBy(destinations, ([, digest]) => digest);
  await withHostedSources(async store => {
    for (const [digest, files] of byDigest) {
      const bytes = await store.load(digest);
      for (const [path] of files) {
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await writeFile(path, bytes, { mode: 0o600 });
      }
    }
  });
}

export async function loadHostedSource(hash: string) {
  return withHostedSources((store) => store.load(hash));
}

export async function saveHostedSource(raw: Buffer) {
  assert.ok(raw.length && raw.length <= limit);
  return withHostedSources((store) => store.save(raw));
}
