import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { Client } from "pg";
import { encode, sha256 } from "./valuation-research-engine-archive.ts";

const calendar = "research/valuation/prospective-calendar.json";
const script = "scripts/valuation-research-exchange-calendar.py";
const source = "https://www.nyse.com/trade/hours-calendars";
const limit = 4 * 1024 * 1024;
type Receipt = { schemaVersion: number; source: string; sourceSha256: string; registeredSha256: string;
  status: "current" | "extension-ready"; proposedCalendarSha256: string | null; archive?: string };

function database() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is required for private calendar source custody.");
  return new Client({ connectionString, connectionTimeoutMillis: 20_000, query_timeout: 60_000 });
}

async function readStoredCalendarSource(client: Client, hash: string) {
  assert.match(hash, /^[a-f0-9]{64}$/);
  const row = (await client.query<{ gzip_sha256: string; gzip_base64: string }>(
    `select gzip_sha256, gzip_base64 from valuation_research_source_objects where source_sha256 = $1`, [hash])).rows[0];
  assert.ok(row, "The private calendar source was not retained.");
  const retained = Buffer.from(row.gzip_base64, "base64");
  assert.equal(sha256(retained), row.gzip_sha256);
  const raw = gunzipSync(retained, { maxOutputLength: limit });
  assert.ok(raw.length && raw.length <= limit);
  assert.equal(sha256(raw), hash, "Retained calendar source does not match its digest.");
  return raw;
}

export async function loadHostedCalendarSource(hash: string) {
  const client = database();
  try {
    await client.connect();
    return await readStoredCalendarSource(client, hash);
  } finally { await client.end(); }
}

export async function saveHostedCalendarSource(raw: Buffer) {
  assert.ok(raw.length && raw.length <= limit);
  const hash = sha256(raw), compressed = gzipSync(raw);
  const client = database();
  try {
    await client.connect();
    await client.query(`insert into valuation_research_source_objects (source_sha256, gzip_sha256, gzip_base64)
      values ($1, $2, $3) on conflict (source_sha256) do nothing`, [hash, sha256(compressed), compressed.toString("base64")]);
    assert.deepEqual(await readStoredCalendarSource(client, hash), raw, "Retained calendar source does not match.");
    return hash;
  } finally { await client.end(); }
}

/** Replay a captured NYSE publication before retaining it and producing a public-safe receipt. */
export async function publishCalendarWatch(archive: string, registeredFile: string, output: string,
  retain: (raw: Buffer) => Promise<string> = saveHostedCalendarSource) {
  const replay = execFileSync("python3", [script, "replay", resolve(registeredFile), resolve(archive)], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const receipt = JSON.parse(replay) as Receipt;
  const raw = readFileSync(join(archive, "nyse.html"));
  const registered = readFileSync(registeredFile);
  assert.equal(receipt.schemaVersion, 1);
  assert.equal(receipt.source, source);
  assert.equal(receipt.sourceSha256, sha256(raw));
  assert.equal(receipt.registeredSha256, sha256(registered));
  assert.ok(raw.length && raw.length <= limit);
  const proposedFile = join(archive, "proposed-calendar.json");
  const proposal = existsSync(proposedFile) ? readFileSync(proposedFile) : null;
  assert.equal(receipt.status === "extension-ready", proposal !== null);
  assert.equal(receipt.proposedCalendarSha256, proposal ? sha256(proposal) : null);
  assert.equal(await retain(raw), receipt.sourceSha256, "Calendar source custody returned a different digest.");
  mkdirSync(output, { recursive: true, mode: 0o700 });
  const metadata = { ...receipt };
  delete metadata.archive;
  writeFileSync(join(output, "receipt.json"), encode({ ...metadata, retainedAt: new Date().toISOString() }), { flag: "wx" });
  if (proposal) writeFileSync(join(output, "proposed-calendar.json"), proposal, { flag: "wx" });
  return metadata;
}

export async function runHostedCalendarWatch(root: string, output: string) {
  const watched = JSON.parse(execFileSync("python3", [script, "watch", calendar, resolve(root)], { encoding: "utf8" })) as Receipt;
  assert.ok(watched.archive);
  return publishCalendarWatch(watched.archive, calendar, output);
}

if (import.meta.main) {
  const [root, output, ...extra] = process.argv.slice(2);
  assert.ok(root && output && !extra.length, "Use WORKSPACE ARTIFACT_DIRECTORY.");
  try { console.log(JSON.stringify(await runHostedCalendarWatch(root, output))); }
  catch (error) {
    const code = (error as { code?: unknown })?.code;
    console.error(typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? `Calendar watch failed (SQLSTATE ${code}).` :
      error instanceof Error ? error.message : "Calendar watch failed.");
    process.exitCode = 1;
  }
}
