import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import type { Client } from "pg";
import { parseSplitEvents, splitFactor } from "../src/lib/stock-splits.ts";
import { connectNeon, loadAppSource } from "./helpers/app-source.ts";
import { readFixtureSchema } from "./helpers/fixture-schema.ts";
import { createTestDatabase, readMigration, skipWithoutPostgres } from "./helpers/postgres.ts";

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
  await client.query(`
    insert into companies (ticker, cik, name, exchange, sector, tagline, price, price_as_of, market_cap, cash_and_equiv, total_debt,
      last_filing_type, last_filing_date, last_filing_period_end, last_filing_accession, default_dcf)
    values ('NVDA', '1045810', 'NVIDIA', 'NASDAQ', 'Semiconductors', '', 205, '2026-12-09', 1000, 0, 0, '10-Q', '2026-12-01', '2026-10-31', 'x', '{}');
    insert into arena_portfolios (id, handle, title, thesis, period_key, locked_at, last_rebalanced_at) values
      ('open', 'Open', 'Open entry', '', '2026-12', '2026-12-01T15:00Z', '2026-12-01T15:00Z'),
      ('expired', 'Expired', 'Expired entry', '', '2026-11', '2026-11-21T15:00Z', '2026-11-21T15:00Z');
    insert into arena_positions (id, portfolio_id, ticker, weight_pct, entry_price, share_basis_date) values
      ('open:NVDA', 'open', 'NVDA', 100, 200, '2026-11-30'), ('expired:NVDA', 'expired', 'NVDA', 100, 200, '2026-11-20');
  `);
}

function runScript(script: string, url: URL, yahoo: unknown) {
  // The fixture loads first, so this answers Yahoo and passes database requests on.
  const mock = `const next = globalThis.fetch;
    globalThis.fetch = async (input, options) => String(input).includes("query1.finance.yahoo.com")
      ? Response.json(${JSON.stringify(yahoo)}) : next(input, options);`;
  return promisify(execFile)(process.execPath, [
    "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
    "--import", resolve("tests/browser/postgres-preload.mjs"),
    "--import", "data:text/javascript," + encodeURIComponent(mock), resolve(script),
  ], { env: {
    ...process.env,
    DATABASE_URL: "postgresql://fixture:fixture@db.amber-test.invalid/fixture",
    AMBER_BROWSER_TEST_DATABASE_URL: url.href,
  } });
}

async function database(t: TestContext) {
  const fixture = await createTestDatabase(t, "amber_browser");
  await seed(fixture.client);
  return fixture;
}

test("split factors cover only the splits between two closes", () => {
  const events = [
    { exDate: "2026-07-02", numerator: 4, denominator: 1 },
    { exDate: "2026-12-10", numerator: 1, denominator: 8 },
  ];
  assert.equal(splitFactor(events, "2026-07-01"), 0.5);
  assert.equal(splitFactor(events, "2026-07-01", "2026-12-09"), 4);
  assert.equal(splitFactor(events, "2026-07-02", "2026-12-10"), 0.125);
  assert.equal(splitFactor(undefined, "2026-07-01"), 1);
  assert.deepEqual(parseSplitEvents({ ...splits, bad: { date: day("2026-12-11"), numerator: 0, denominator: 1 } }),
    [{ exDate: "2026-12-10", numerator: 10, denominator: 1 }]);
});

test("Arena returns follow the share basis of the saved price", { skip: skipWithoutPostgres }, async (t) => {
  const { client, url } = await database(t);
  await runScript("scripts/sync-splits.ts", url, nvda);
  await runScript("scripts/sync-splits.ts", url, nvda);
  assert.deepEqual((await client.query("select ticker, ex_date::text, numerator, denominator from stock_splits")).rows,
    [{ ticker: "NVDA", ex_date: "2026-12-10", numerator: 10, denominator: 1 }]);

  connectNeon(t, client);
  t.mock.method(globalThis, "fetch", async (input: string) => Response.json(input.includes("/SPY") ? spy : nvda));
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
  const { client, url } = await database(t);
  await runScript("scripts/close-arena-month.ts", url, nvda);
  assert.equal((await client.query("select final_return_pct from arena_portfolios where id = 'expired'")).rows[0].final_return_pct, 5);
});

test("a split check that fails reports the company", { skip: skipWithoutPostgres }, async (t) => {
  const { url } = await database(t);
  await assert.rejects(runScript("scripts/sync-splits.ts", url, { chart: { result: [] } }), /Could not check splits for NVDA/);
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
