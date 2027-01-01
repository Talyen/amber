import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Client } from "pg";
import { closeArenaMonth } from "../scripts/close-arena-month.ts";
import { syncSplits } from "../scripts/sync-splits.ts";
import { connectNeon, loadAppSource } from "./helpers/app-source.ts";
import { readFixtureSchema } from "./helpers/fixture-schema.ts";
import { createTestDatabase, readMigration, seedCompany, skipWithoutPostgres } from "./helpers/postgres.ts";

loadAppSource({
  "@/data/repository": `export const getFundamentalsIndex = async () => [];
    export const isDbAvailable = () => true;
    export const recordDbError = () => {};`,
});

const day = (date: string) => Date.parse(`${date}T14:30:00Z`) / 1000;
const splits = { split: { date: day("2026-12-10"), numerator: 10, denominator: 1 } };

function chart(closes: Record<string, number>, events?: { splits: typeof splits }) {
  const close = Object.values(closes);
  return { chart: { result: [{
    timestamp: Object.keys(closes).map(day), events,
    indicators: { quote: [{ close }], adjclose: [{ adjclose: close }] },
  }] } };
}

// Yahoo restates every earlier close for a split.
const nvda = chart({ "2026-11-20": 20, "2026-11-30": 21, "2026-12-01": 20, "2026-12-09": 20.5, "2026-12-28": 21 }, { splits });
const spy = chart({ "2026-11-20": 100, "2026-11-30": 100, "2026-12-01": 100, "2026-12-09": 101, "2026-12-28": 102 });

async function seed(client: Client) {
  await client.query(readFixtureSchema());
  await seedCompany(client, {
    ticker: "NVDA", name: "NVIDIA", price: 205, priceAsOf: "2026-12-09",
    lastFilingDate: "2026-12-01", lastFilingPeriodEnd: "2026-10-31", lastFilingAccession: "x",
  });
  await client.query(`
    insert into arena_portfolios (id, handle, title, thesis, period_key, locked_at, last_rebalanced_at) values
      ('open', 'Open', 'Open entry', '', '2026-12', '2026-12-01T15:00Z', '2026-12-01T15:00Z'),
      ('expired', 'Expired', 'Expired entry', '', '2026-11', '2026-11-21T15:00Z', '2026-11-21T15:00Z');
    insert into arena_positions (id, portfolio_id, ticker, weight_pct, entry_price, share_basis_date) values
      ('open:NVDA', 'open', 'NVDA', 100, 200, '2026-11-30'), ('expired:NVDA', 'expired', 'NVDA', 100, 200, '2026-11-20');
  `);
}

const FIXTURE_DB = "postgresql://fixture:fixture@fixture.example/database";

async function database(t: TestContext) {
  const fixture = await createTestDatabase(t);
  await seed(fixture.client);
  return fixture;
}

test("Arena returns follow the share basis of the saved price", { skip: skipWithoutPostgres }, async (t) => {
  const { client } = await database(t);
  connectNeon(t, client);
  t.mock.method(globalThis, "fetch", async (input: string) => Response.json(input.includes("/SPY") ? spy : nvda));
  await syncSplits({ databaseUrl: FIXTURE_DB, retryDelayMs: 0 });
  await syncSplits({ databaseUrl: FIXTURE_DB, retryDelayMs: 0 });
  assert.deepEqual((await client.query("select ticker, ex_date::text, numerator, denominator from stock_splits")).rows,
    [{ ticker: "NVDA", ex_date: "2026-12-10", numerator: 10, denominator: 1 }]);

  const { getArenaLeaderboard, getArenaPerformance, getArenaPortfolioById } = await import("../src/data/arena-repository.ts");

  // The split is on record, but the saved close is still from the day before it.
  const before = await getArenaPortfolioById("open", { forSocialImage: true });
  assert.equal(before?.totalReturnPct, 2.5);
  assert.equal(before.positions[0].entryPrice, 200);
  // The chart already uses restated closes.
  const beforeCurve = await getArenaPerformance(before, { forSocialImage: true });
  assert.equal(beforeCurve.curvePoints.find(({ date }) => date === "2026-12-09")?.portfolioPct, 2.5);

  await client.query("update companies set price = 21, price_as_of = '2026-12-28'");
  const after = await getArenaPortfolioById("open");
  assert.equal(after?.totalReturnPct, 5);
  assert.equal(after.positions[0].entryPrice, 20);
  assert.equal((await getArenaLeaderboard()).find(({ id }) => id === "open")?.totalReturnPct, 5);
  const { curvePoints } = await getArenaPerformance(after);
  assert.deepEqual(curvePoints.map(({ date, portfolioPct }) => [date, portfolioPct]),
    [["2026-12-01", 0], ["2026-12-09", 2.5], ["2026-12-28", 5]]);
});

test("closing a period accounts for a split after the period ended", { skip: skipWithoutPostgres }, async (t) => {
  const { client } = await database(t);
  connectNeon(t, client);
  t.mock.method(globalThis, "fetch", async () => Response.json(nvda));
  await closeArenaMonth({ databaseUrl: FIXTURE_DB });
  assert.equal((await client.query("select final_return_pct from arena_portfolios where id = 'expired'")).rows[0].final_return_pct, 5);
});

test("a split check that fails reports the company", { skip: skipWithoutPostgres }, async (t) => {
  const { client } = await database(t);
  connectNeon(t, client);
  t.mock.method(globalThis, "fetch", async () => Response.json({ chart: { result: [] } }));
  await assert.rejects(syncSplits({ databaseUrl: FIXTURE_DB, retryDelayMs: 0 }), /Could not check splits for NVDA/);
});

test("the migration dates earlier entries once", { skip: skipWithoutPostgres }, async (t) => {
  const { client } = await database(t);
  const migration = readMigration("0047_arena_stock_splits.sql");
  const dates = async () => (await client.query("select share_basis_date::text as date from arena_positions order by id")).rows.map(({ date }) => date);
  await client.query("drop table stock_splits; alter table arena_positions drop column share_basis_date");
  await client.query(migration);
  assert.deepEqual(await dates(), ["2026-11-21", "2026-12-01"]);
  await client.query("update arena_positions set share_basis_date = '2026-12-15' where id = 'open:NVDA'");
  await client.query(migration);
  assert.deepEqual(await dates(), ["2026-11-21", "2026-12-15"]);
});
