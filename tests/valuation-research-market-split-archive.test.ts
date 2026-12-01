import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { Client } from "pg";
import { sha256 } from "../scripts/valuation-research-engine-archive.ts";
import {
  latestHostedMarketSplitSnapshot,
  saveHostedMarketSplitSnapshot,
  type SplitSnapshot,
} from "../scripts/valuation-research-market-split-archive.ts";

const postgresUrl = process.env.AMBER_TEST_POSTGRES_URL;
const csv = Buffer.from("act_symbol,ex_date,to_factor,for_factor\nAAA,2026-11-20,2,1\n");
const revision = "a".repeat(32);
const firstObserved = "2026-12-01T14:00:00.000Z";
const nextObserved = "2026-12-01T15:00:00.000Z";
const cutoff = Date.parse("2026-12-01T16:00:00Z");

function snapshot(id: string, observedAt: string, bytes = csv): SplitSnapshot {
  return { schemaVersion: 1, revision: id, observedAt,
    source: `https://www.dolthub.com/csv/post-no-preference/stocks/${id}/split`,
    csvSha256: sha256(bytes), rows: 1, basisSignals: 1, latestEffectiveDate: "2026-11-20" };
}

test("hosted split snapshots preserve the original observation and verify point-in-time replay", { skip: !postgresUrl }, async (t) => {
  const url = new URL(postgresUrl!);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  const name = `amber_split_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Client({ connectionString: url.toString() });
  await admin.connect();
  t.after(() => admin.end());
  await admin.query(`create database "${name}"`);
  url.pathname = `/${name}`;
  const db = new Client({ connectionString: url.toString() });
  await db.connect();
  t.after(async () => {
    await db.end();
    const cleanup = new Client({ connectionString: postgresUrl });
    await cleanup.connect();
    try { await cleanup.query(`drop database "${name}"`); } finally { await cleanup.end(); }
  });
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url.toString();
  t.after(() => {
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const file of ["0023_valuation_research_source_objects.sql", "0032_valuation_research_split_snapshots.sql"]) {
      await db.query(readFileSync(new URL(`../drizzle/${file}`, import.meta.url), "utf8"));
    }
  }

  const original = snapshot(revision, firstObserved);
  assert.equal(await latestHostedMarketSplitSnapshot(cutoff), null);
  const first = await saveHostedMarketSplitSnapshot(original, csv, cutoff);
  assert.equal(first.status, "archived");
  const retry = await saveHostedMarketSplitSnapshot(snapshot(revision, nextObserved), csv, cutoff);
  assert.deepEqual(retry, { ...first, status: "already-archived" });
  const second = snapshot("b".repeat(32), nextObserved);
  assert.equal((await saveHostedMarketSplitSnapshot(second, csv, cutoff)).status, "archived");
  assert.equal((await db.query("select count(*) as count from valuation_research_source_objects")).rows[0].count, "1");
  assert.equal(await latestHostedMarketSplitSnapshot(Date.parse(firstObserved) - 1), null);
  const replay = await latestHostedMarketSplitSnapshot(Date.parse(nextObserved) - 1);
  assert.deepEqual(replay?.snapshot, original);
  assert.equal(replay?.snapshotSha256, first.snapshotSha256);
  assert.deepEqual(replay?.splitRows, [{ act_symbol: "AAA", ex_date: "2026-11-20", to_factor: "2", for_factor: "1" }]);
  assert.deepEqual((await latestHostedMarketSplitSnapshot(cutoff))?.snapshot, second);

  const changed = Buffer.from(csv.toString().replace("2,1", "3,1"));
  await assert.rejects(saveHostedMarketSplitSnapshot(snapshot(revision, nextObserved, changed), changed, cutoff), /conflicts/);
  assert.equal((await db.query("select count(*) as count from valuation_research_source_objects")).rows[0].count, "1");
  const invalid = gzipSync(changed);
  await db.query("update valuation_research_source_objects set gzip_sha256 = $1, gzip_base64 = $2",
    [sha256(invalid), invalid.toString("base64")]);
  await assert.rejects(latestHostedMarketSplitSnapshot(cutoff), /Expected values to be strictly equal/);
});
