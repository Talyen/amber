import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { Client } from "pg";
import { collectDelistingNotices, readDelistingNotices } from "../scripts/valuation-research-delisting-notices.ts";
import { loadHostedDelistingEvidence, saveHostedDelistingIndex, verifiedHostedDelistingDates,
  verifyHostedDelistingAccess } from "../scripts/valuation-research-delisting-store.ts";

const raw = Buffer.from([
  "Description:           Daily Index of EDGAR Dissemination Feed", "Last Data Received:    Oct 1, 2020", "",
  "CIK|Company Name|Form Type|Date Filed|File Name", "--------------------------------------------------------------------------------",
  "1234567|Example Company|25-NSE|20200930|edgar/data/1234567/0001354457-20-000123.txt", "",
].join("\r\n"));

test("Postgres retains and replays original indexes without backdating source custody", {
  skip: !process.env.AMBER_TEST_POSTGRES_URL && "Set AMBER_TEST_POSTGRES_URL to local Postgres",
}, async (t) => {
  const serverUrl = process.env.AMBER_TEST_POSTGRES_URL!;
  const url = new URL(serverUrl);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
  const admin = new Client({ connectionString: serverUrl });
  await admin.connect();
  const databaseName = `amber_delist_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`create database ${databaseName}`);
  url.pathname = `/${databaseName}`;
  const old = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url.href;
  const sql = new Client({ connectionString: url.href });
  t.after(async () => {
    await sql.end();
    if (old === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = old;
    await admin.query(`drop database ${databaseName}`);
    await admin.end();
  });
  await sql.connect();
  for (const name of ["0023_valuation_research_source_objects.sql", "0024_valuation_research_delisting_indexes.sql",
    "0040_valuation_delisting_index_sources.sql", "0040_valuation_delisting_index_sources.sql"]) {
    await sql.query(readFileSync(join("drizzle", name), "utf8"));
  }
  await verifyHostedDelistingAccess();
  const cli = execFileSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
    "scripts/valuation-research-delisting-notices.ts", "--verify"],
  { env: { ...process.env, DATABASE_URL: url.href }, encoding: "utf8", timeout: 15_000 });
  assert.equal(JSON.parse(cli).status, "ready");
  const receipt = readDelistingNotices("2020-10-01", raw);
  await sql.query(`insert into valuation_research_delisting_indexes (index_date, source_sha256, notices, recorded_at)
    values ($1, $2, $3, '2020-10-02T00:00:00Z')`, [receipt.indexDate, receipt.sourceSha256, JSON.stringify(receipt.notices)]);
  const oldTime = Date.parse("2020-10-03T00:00:00Z");
  let legacy = await loadHostedDelistingEvidence("2020-09-30", "2020-10-01", oldTime, ["0001234567"]);
  assert.equal(legacy.leads[0].evidence, "original-index-not-retained");
  assert.equal(legacy.originalIndexRows, 0);
  assert.equal((await verifiedHostedDelistingDates("2020-10-01", "2020-10-01")).size, 0);
  const directory = Buffer.from(JSON.stringify({ directory: { name: "daily-index/2020/QTR4/",
    item: [{ name: "master.20201001.idx" }] } }));
  const collected = await collectDelistingNotices("2020-10-01", "2020-10-01", async (path) => {
    if (path.endsWith("index.json")) return directory;
    if (path.endsWith("master.20201001.idx")) return raw;
    throw new Error(`Unexpected SEC path ${path}`);
  }, new Set(), saveHostedDelistingIndex);
  assert.equal(collected.scanned, 1);
  await Promise.all([saveHostedDelistingIndex(receipt, raw), saveHostedDelistingIndex(receipt, raw)]);
  assert.equal((await verifiedHostedDelistingDates("2020-10-01", "2020-10-01")).has("2020-10-01"), true);
  legacy = await loadHostedDelistingEvidence("2020-09-30", "2020-10-01", oldTime, ["0001234567"]);
  assert.equal(legacy.leads[0].evidence, "original-index-not-retained");
  const now = Date.now() + 60_000;
  const replay = await loadHostedDelistingEvidence("2020-09-30", "2020-10-01", now, ["0001234567"]);
  assert.equal(replay.leads[0].evidence, "replayed-original-index");
  assert.equal(replay.leads[0].sourceSha256, receipt.sourceSha256);
  assert.equal(replay.originalIndexRows, 1);
  assert.equal((await loadHostedDelistingEvidence("2020-09-30", "2020-10-01", now, ["0009999999"])).leads.length, 0);
  await sql.query("update valuation_research_delisting_indexes set notices = '[]'::jsonb");
  await assert.rejects(loadHostedDelistingEvidence("2020-09-30", "2020-10-01", now, ["0001234567"]), /missing or changed/);
  await sql.query("update valuation_research_delisting_indexes set notices = $1::jsonb", [JSON.stringify(receipt.notices)]);
  const bad = gzipSync(Buffer.from("different"));
  await sql.query(`update valuation_research_source_objects set gzip_base64 = $1,
    gzip_sha256 = encode(sha256(decode($1,'base64')),'hex')`, [bad.toString("base64")]);
  await assert.rejects(loadHostedDelistingEvidence("2020-09-30", "2020-10-01", now, ["0001234567"]), /source digest changed/);
});
