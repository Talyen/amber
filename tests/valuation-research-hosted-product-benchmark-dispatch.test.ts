import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Client } from "pg";
import { dispatchHostedProductBenchmark, verifyHostedProductBenchmark } from "../scripts/valuation-research-hosted-product-benchmark-dispatch.ts";
import { publicBenchmarkClock, type PublicBenchmarkWindow } from "../scripts/valuation-research-hosted-public-benchmark-clock.ts";

const windows: PublicBenchmarkWindow[] = [
  { quarter: "2026q4", horizon: 3, from: "2026-12-31", through: "2030-01-04", closeAt: "2030-01-04T21:00:00Z" },
  { quarter: "2027q1", horizon: 3, from: "2027-03-31", through: "2030-04-01", closeAt: "2030-04-01T20:00:00Z" },
];

test("product scheduler uses the shared calendar gate and limits work to one rotating captured window", async () => {
  assert.deepEqual(publicBenchmarkClock(Date.parse("2029-06-01T12:00:00Z")), { eligible: false, windows: [] });
  let reads = 0, publications = 0;
  const quarters = async () => { reads++; return ["2026q4", "2027q1"]; };
  assert.equal((await dispatchHostedProductBenchmark({ windows: [], quarters })).status, "waiting-for-benchmark-maturity");
  assert.equal(reads, 0);
  assert.equal((await dispatchHostedProductBenchmark({ windows, quarters: async () => [] })).status, "waiting-for-product-entry");
  const publish: NonNullable<Parameters<typeof dispatchHostedProductBenchmark>[0]>["publish"] = async (quarter, horizon) => {
    publications++;
    return { status: "benchmark-checkpoint-current", quarter, horizon, evidenceSha256: "a".repeat(64) };
  };
  const first = await dispatchHostedProductBenchmark({ now: 0, windows, quarters, publish });
  const second = await dispatchHostedProductBenchmark({ now: 86_400_000, windows, quarters, publish });
  assert.equal(first.status, "benchmark-checkpoint-processed");
  assert.equal(second.status, "benchmark-checkpoint-processed");
  if (first.status !== "benchmark-checkpoint-processed" || second.status !== "benchmark-checkpoint-processed") throw new Error();
  assert.equal(first.quarter, "2026q4");
  assert.equal(second.quarter, "2027q1");
  assert.equal(publications, 2);
  const waiting = await dispatchHostedProductBenchmark({ now: 0, windows, quarters,
    publish: async () => { throw new Error("Hosted benchmark archives are missing for 2027-01, 2027-02."); } });
  assert.equal(waiting.status, "waiting-for-benchmark-sources");
  await assert.rejects(dispatchHostedProductBenchmark({ now: 0, windows, quarters,
    publish: async () => { throw new Error("Corrupt evidence"); } }), /Corrupt evidence/);
});

test("readiness checks all product archive privileges without writing", { skip: !process.env.AMBER_TEST_POSTGRES_URL }, async (t) => {
  const url = new URL(process.env.AMBER_TEST_POSTGRES_URL!);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  const id = randomUUID().replaceAll("-", "");
  const database = `amber_bench_${id}`, role = `amber_bench_${id}`;
  const admin = new Client({ connectionString: url.href });
  await admin.connect();
  await admin.query(`create role ${role}`);
  await admin.query(`create database ${database}`);
  const dbUrl = new URL(url.href); dbUrl.pathname = `/${database}`;
  const db = new Client({ connectionString: dbUrl.href });
  await db.connect();
  const prior = process.env.DATABASE_URL;
  t.after(async () => {
    if (prior === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = prior;
    await db.end();
    try { await admin.query(`drop database ${database}`); await admin.query(`drop role ${role}`); } finally { await admin.end(); }
  });
  const tables = ["valuation_research_archives", "valuation_research_product_entries", "valuation_research_source_objects",
    "valuation_research_partial_quotes", "valuation_research_monthly_backups"];
  for (const table of tables) await db.query(`create table ${table} (id integer)`);
  await db.query(`grant select, insert on ${tables.join(", ")} to ${role}`);
  dbUrl.searchParams.set("options", `-c role=${role}`);
  process.env.DATABASE_URL = dbUrl.href;
  assert.deepEqual(await verifyHostedProductBenchmark(), { status: "verified" });
  for (const table of ["valuation_research_archives", "valuation_research_product_entries", "valuation_research_monthly_backups"]) {
    await db.query(`revoke insert on ${table} from ${role}`);
    await assert.rejects(verifyHostedProductBenchmark(), /access is unavailable/);
    await db.query(`grant insert on ${table} to ${role}`);
  }
  await db.query(`revoke select on valuation_research_partial_quotes from ${role}`);
  await assert.rejects(verifyHostedProductBenchmark(), /access is unavailable/);
  for (const table of tables) assert.equal(Number((await db.query(`select count(*) as count from ${table}`)).rows[0].count), 0);
});
