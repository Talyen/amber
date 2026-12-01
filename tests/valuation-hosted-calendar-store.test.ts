import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { test } from "node:test";
import { Client } from "pg";
import { sha256 } from "../scripts/valuation-research-engine-archive.ts";
import { loadHostedCalendarSource, saveHostedCalendarSource } from "../scripts/valuation-research-hosted-calendar.ts";

const url = process.env.AMBER_TEST_POSTGRES_URL;
test("NYSE raw source custody is immutable and rejects a mismatched existing object", { skip: !url }, async (t) => {
  const parsed = new URL(url!);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname));
  const admin = new Client({ connectionString: parsed.href });
  await admin.connect();
  const database = `amber_calendar_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`create database ${database}`);
  parsed.pathname = `/${database}`;
  const client = new Client({ connectionString: parsed.href });
  await client.connect();
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = parsed.href;
  t.after(async () => {
    if (previous === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous;
    await client.end();
    try { await admin.query(`drop database ${database}`); } finally { await admin.end(); }
  });
  await client.query(readFileSync("drizzle/0023_valuation_research_source_objects.sql", "utf8"));
  const source = Buffer.from("sample official content"), hash = sha256(source);
  assert.equal(await saveHostedCalendarSource(source), hash);
  assert.equal(await saveHostedCalendarSource(source), hash);
  assert.deepEqual(await loadHostedCalendarSource(hash), source);
  const altered = Buffer.from("another expected source"), wrong = gzipSync(Buffer.from("wrong content"));
  await client.query(`insert into valuation_research_source_objects (source_sha256, gzip_sha256, gzip_base64)
    values ($1, $2, $3)`, [sha256(altered), sha256(wrong), wrong.toString("base64")]);
  await assert.rejects(saveHostedCalendarSource(altered), /does not match/);
});
