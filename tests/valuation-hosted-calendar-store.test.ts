import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { test } from "node:test";
import { sha256 } from "../scripts/valuation-research-engine-archive.ts";
import { loadHostedCalendarSource, saveHostedCalendarSource } from "../scripts/valuation-research-hosted-calendar.ts";
import { createTestDatabase, skipWithoutPostgres } from "./helpers/postgres.ts";

test("NYSE raw source custody is immutable and rejects a mismatched existing object", { skip: skipWithoutPostgres }, async (t) => {
  const { client } = await createTestDatabase(t, { migrations: ["0023_valuation_research_source_objects.sql"] });
  const source = Buffer.from("sample official content"), hash = sha256(source);
  assert.equal(await saveHostedCalendarSource(source), hash);
  assert.equal(await saveHostedCalendarSource(source), hash);
  assert.deepEqual(await loadHostedCalendarSource(hash), source);
  const altered = Buffer.from("another expected source"), wrong = gzipSync(Buffer.from("wrong content"));
  await client.query(`insert into valuation_research_source_objects (source_sha256, gzip_sha256, gzip_base64)
    values ($1, $2, $3)`, [sha256(altered), sha256(wrong), wrong.toString("base64")]);
  await assert.rejects(saveHostedCalendarSource(altered), /does not match/);
});
