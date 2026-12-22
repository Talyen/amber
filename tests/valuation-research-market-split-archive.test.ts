import assert from "node:assert/strict";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { sha256 } from "../scripts/valuation-research-engine-archive.ts";
import {
  downloadSplitSource,
  latestHostedMarketSplitSnapshot,
  saveHostedMarketSplitSnapshot,
  type SplitSnapshot,
} from "../scripts/valuation-research-market-split-archive.ts";
import { createTestDatabase, skipWithoutPostgres } from "./helpers/postgres.ts";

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

test("hosted split snapshots preserve the original observation and verify point-in-time replay", { skip: skipWithoutPostgres }, async (t) => {
  const { client: db } = await createTestDatabase(t, { applyTwice: true,
    migrations: ["0023_valuation_research_source_objects.sql", "0032_valuation_research_split_snapshots.sql"] });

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

test("split downloads retry stalled and failing requests, then give up", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const timeout = () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); };
  const status = (code: number) => () => new Response("unavailable", { status: code });
  const ok = () => new Response(csv);
  let calls = 0;
  const respond = (...steps: (() => Response)[]) => {
    calls = 0;
    t.mock.method(globalThis, "fetch", async () => steps[Math.min(calls++, steps.length - 1)]());
    return downloadSplitSource("https://www.dolthub.com/fixture", [0, 0]);
  };

  assert.deepEqual(await respond(timeout, status(503), ok), csv);
  assert.equal(calls, 3);
  await assert.rejects(respond(timeout), /aborted due to timeout/);
  assert.equal(calls, 3);
  await assert.rejects(respond(status(429)), /HTTP 429/);
  assert.equal(calls, 3);
  await assert.rejects(respond(status(404), ok), /HTTP 404/);
  assert.equal(calls, 1);
  await assert.rejects(respond(() => new Response(""), ok), /response size/);
  assert.equal(calls, 1);
});
