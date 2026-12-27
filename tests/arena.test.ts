import assert from "node:assert/strict";
import { createTestDatabase, readMigration, skipWithoutPostgres } from "./helpers/postgres.ts";
import { test } from "node:test";
import { drizzle } from "drizzle-orm/neon-http";
import { Client } from "pg";
import { deleteActiveArenaEntry } from "../src/data/arena-entry.ts";
import { arenaBenchmark, arenaClosingReturn, arenaPerformanceWindow, buildArenaPerformance, isArenaIndexBot } from "../src/lib/arena-equity.ts";
import { isArenaHandleConflict } from "../src/lib/arena-handle.ts";
import { arenaIndexPeriodReturn, arenaMonth, arenaPeriodBounds, lastTradingClose } from "../src/lib/arena-period.ts";
import { parseArenaWeights, roundWeightsToHundred } from "../src/lib/arena-weights.ts";

const entry = {
  periodKey: "2026-11",
  lockedAt: "2026-11-12T20:00:00Z",
  lastRebalancedAt: "2026-11-12T20:00:00Z",
  isBot: false,
  rebalances: [],
};

test("the scorecard uses the recorded entry and shares the closing benchmark across views", () => {
  const window = arenaPerformanceWindow(entry);
  assert.ok(window);
  const series = new Map([
    ["MSFT", new Map([["2026-11-02", 100], ["2026-11-12", 120], ["2026-11-20", 125], ["2026-11-23", 132], ["2026-12-01", 135]])],
    ["SPY", new Map([["2026-11-02", 100], ["2026-11-11", 125], ["2026-11-12", 127.5], ["2026-11-23", 130], ["2026-12-01", 140]])],
  ]);
  const performance = buildArenaPerformance(
    [{ ticker: "MSFT", weightPct: 100, entryPrice: 128 }],
    series, window, { nav: 100, totalReturnPct: 3.13 },
  );
  assert.deepEqual(performance, {
    spyReturn: 4,
    curvePoints: [
      { date: "2026-11-12", portfolioPct: -6.25, spyPct: 2 },
      { date: "2026-11-23", portfolioPct: 3.13, spyPct: 4 },
    ],
  });
});

test("rebalanced entries use the summary when historical holdings are unavailable", () => {
  const window = arenaPerformanceWindow({ ...entry, rebalances: [{}] });
  assert.ok(window);
  assert.equal(window.includeHoldings, false);
  assert.equal(arenaPerformanceWindow({ ...entry, lastRebalancedAt: "2026-11-20T20:00:00Z" })?.includeHoldings, false);
  // Seeded bot entries predate the default last-rebalanced timestamp.
  assert.equal(arenaPerformanceWindow({ ...entry, isBot: true, lastRebalancedAt: "2026-11-20T20:00:00Z" })?.includeHoldings, true);

  const spy = new Map([["2026-11-02", 100], ["2026-11-11", 125], ["2026-11-23", 130]]);
  assert.deepEqual(buildArenaPerformance([], new Map([["SPY", spy]]), window, { nav: 103, totalReturnPct: 8 }), {
    spyReturn: 4,
    curvePoints: [],
  });
});

test("seeded bots benchmark against the trading close before entry", () => {
  const window = arenaPerformanceWindow({
    ...entry,
    lockedAt: "2026-11-02T14:30:00Z",
    isBot: true,
  });
  assert.ok(window);
  const spy = new Map([["2026-10-30", 100], ["2026-11-02", 102], ["2026-11-03", 103]]);
  assert.equal(buildArenaPerformance([], new Map([["SPY", spy]]), window, { nav: 100, totalReturnPct: 0 }).spyReturn, 3);
});

test("entries in the same month use their own SPY baseline, including on the scorecard", () => {
  const spy = new Map([
    ["2026-10-30", 100], ["2026-11-11", 110], ["2026-11-12", 111], ["2026-11-30", 112],
  ]);
  const earlier = arenaPerformanceWindow({ ...entry, lockedAt: "2026-11-01T20:00:00Z" });
  const later = arenaPerformanceWindow(entry);
  assert.ok(earlier && later);
  assert.equal(arenaBenchmark(spy, earlier)?.spyReturn, 12);
  const comparison = arenaBenchmark(spy, later)?.spyReturn;
  assert.equal(comparison, 1.82);
  assert.equal(buildArenaPerformance([], new Map([["SPY", spy]]), later, {
    nav: 100,
    totalReturnPct: 5,
  }).spyReturn, comparison);
});

test("the synthetic SPY position charts returns from the actual benchmark close", () => {
  const window = arenaPerformanceWindow({ ...entry, lockedAt: "2026-11-02T14:30:00Z", isBot: true });
  assert.ok(window);
  const spy = new Map([["2026-10-30", 500], ["2026-11-02", 510], ["2026-11-30", 525]]);
  assert.deepEqual(buildArenaPerformance([
    { ticker: "SPY", weightPct: 100, entryPrice: 100 },
  ], new Map([["SPY", spy]]), window, { nav: 100, totalReturnPct: 5, tracksBenchmark: true }), {
    spyReturn: 5,
    curvePoints: [
      { date: "2026-11-02", portfolioPct: 2, spyPct: 2 },
      { date: "2026-11-30", portfolioPct: 5, spyPct: 5 },
    ],
  });
  assert.ok(isArenaIndexBot({ id: "bot-sp500-index-2026-11", botTheme: null, isBot: true }));
  assert.equal(isArenaIndexBot({ id: "bot-sp500-index-2026-11", botTheme: "Index Fund", isBot: false }), false);
});

test("closing a portfolio only requires prices for funded positions", () => {
  const positions = [
    { ticker: "MSFT", weightPct: 100, entryPrice: 100 },
    { ticker: "MISSING", weightPct: 0, entryPrice: 50 },
  ];
  assert.equal(arenaClosingReturn(positions, new Map([["MSFT", 110]]), 105), 15.5);
  assert.equal(arenaClosingReturn(positions, new Map(), 105), undefined);
  assert.equal(arenaClosingReturn(positions.slice(1), new Map([["MISSING", 50]]), 105), undefined);
});

test("unwraps the handle constraint from Drizzle database errors", () => {
  const violation = Object.assign(new Error("duplicate owner"), { constraint: "amber_handle_owner" });
  assert.equal(isArenaHandleConflict(new Error("query failed", { cause: violation })), true);
  assert.equal(isArenaHandleConflict(new Error("other constraint")), false);
});

test("Postgres serializes case-insensitive Arena handle claims across profile and portfolio writes", {
  skip: skipWithoutPostgres,
}, async (t) => {
  const { client, url } = await createTestDatabase(t);
  await client.query(`
    CREATE TABLE public."user" (id text PRIMARY KEY, handle text);
    CREATE TABLE public.arena_portfolios (id text PRIMARY KEY, user_id text, handle text NOT NULL);
    INSERT INTO public."user" (id) VALUES ('a'), ('b');
    INSERT INTO public.arena_portfolios VALUES ('bot', NULL, 'bot_handle');
  `);
  const migration = readMigration("0003_arena_handle_ownership.sql");
  await client.query(migration);
  await client.query(migration);

  // Both claims must be pending before either deferred constraint runs.
  const rival = new Client({ connectionString: url.href, query_timeout: 10_000 });
  await rival.connect();
  try {
    await client.query(`BEGIN; UPDATE public."user" SET handle = 'Claim' WHERE id = 'a'`);
    await rival.query(`BEGIN; INSERT INTO public.arena_portfolios VALUES ('entry', 'b', 'cLaIm')`);
    const claims = await Promise.allSettled([client.query("COMMIT"), rival.query("COMMIT")]);
    assert.equal(claims.filter(result => result.status === "fulfilled").length, 1);
    const rejected = claims.find(result => result.status === "rejected");
    assert.ok(isArenaHandleConflict(rejected?.reason));
  } finally {
    await rival.end();
  }

  await assert.rejects(client.query(`UPDATE public."user" SET handle = 'BOT_HANDLE' WHERE id = 'a'`), isArenaHandleConflict);
  await client.query(`BEGIN;
    UPDATE public."user" SET handle = 'second' WHERE id = 'a';
    INSERT INTO public.arena_portfolios VALUES ('archive', 'a', 'Second');
    COMMIT;`);
  await assert.rejects(client.query(`UPDATE public."user" SET handle = 'SECOND' WHERE id = 'b'`), isArenaHandleConflict);
});

const epoch = (date: string) => Date.parse(date) / 1000;

test("uses UTC calendar boundaries for monthly and yearly Arena results", () => {
  assert.equal(arenaMonth(new Date("2026-01-31T20:00:00-08:00")), "2026-02");
  assert.deepEqual(arenaPeriodBounds("2024-02"), {
    start: epoch("2024-02-01"),
    end: epoch("2024-03-01"),
  });
  assert.deepEqual(arenaPeriodBounds("2025"), {
    start: epoch("2025-01-01"),
    end: epoch("2026-01-01"),
  });
  assert.equal(arenaPeriodBounds("2025-13"), null);
});

test("uses the last valid trading close inside the expired period", () => {
  const bounds = arenaPeriodBounds("2026-10");
  assert.ok(bounds);
  assert.equal(lastTradingClose([
    epoch("2026-11-02"),
    epoch("2026-10-30"),
    epoch("2026-10-29"),
    epoch("2026-10-31"),
  ], [145, 120, 112, null], bounds), 120);
  assert.equal(lastTradingClose([epoch("2026-11-02")], [145], bounds), undefined);
});

test("the expired SPY benchmark closes from the pre-period trading close to the final in-period close", () => {
  const bounds = arenaPeriodBounds("2026-11");
  assert.ok(bounds);
  const timestamps = ["2026-10-01", "2026-10-30", "2026-11-02", "2026-11-30", "2026-12-01"].map(epoch);
  assert.equal(arenaIndexPeriodReturn(timestamps, [480, 500, 510, 525, 600], bounds), 5);
  assert.equal(arenaIndexPeriodReturn(timestamps, [480, null, 510, 525, 600], bounds), undefined);
  assert.equal(arenaIndexPeriodReturn(timestamps, [480, 500, null, null, 600], bounds), undefined);
});

test("ignores malformed positions and preserves the last weight for a duplicate ticker", () => {
  assert.deepEqual(
    parseArenaWeights([
      null,
      { ticker: " msft ", weight: 1 },
      { ticker: "MSFT", weight: "3" },
      { ticker: "AAPL", weight: 1 },
      { ticker: "NVDA", weight: true },
      { ticker: "AMZN", weight: 0 },
    ]),
    new Map([["MSFT", 75], ["AAPL", 25]])
  );
});

test("normalizes finite weights without overflowing or rounding allocations to zero", () => {
  const weights = parseArenaWeights([
    { ticker: "MSFT", weight: Number.MAX_VALUE },
    { ticker: "AAPL", weight: Number.MAX_VALUE },
    { ticker: "NVDA", weight: 1e301 },
  ]);
  assert.ok(weights.get("NVDA")! > 0);
  assert.ok(Math.abs([...weights.values()].reduce((a, b) => a + b, 0) - 100) < 1e-10);
});

test("allocations that underflow to zero do not count toward the required holdings", () => {
  const weights = parseArenaWeights([
    { ticker: "MSFT", weight: Number.MAX_VALUE },
    { ticker: "AAPL", weight: Number.MIN_VALUE },
    { ticker: "NVDA", weight: Number.MIN_VALUE },
  ]);
  assert.deepEqual([...weights], [["MSFT", 100]]);
});

test("withdrawal deletes only the selected user's open community entry, including legacy UTC dates", {
  skip: skipWithoutPostgres,
}, async (t) => {
  const { client } = await createTestDatabase(t);
  await client.query(`
    CREATE TABLE arena_portfolios (id text PRIMARY KEY, user_id text, handle text, is_bot integer,
      final_return_pct real, period_key text, locked_at timestamptz);
    INSERT INTO arena_portfolios VALUES
      ('active', 'a', 'Alice', 0, null, '2026-11', null),
      ('rival', 'b', 'Bob', 0, null, '2026-11', null),
      ('bot', 'a', 'Bot', 1, null, '2026-11', null),
      ('closed', 'a', 'Alice', 0, 0, '2026-11', null),
      ('past', 'a', 'Alice', 0, null, '2026-10', null),
      ('legacy', 'a', 'Alice', 0, null, null, '2026-10-31 22:00:00-07');
  `);
  async function withdraw(id: string) {
    const { sql, params } = deleteActiveArenaEntry(drizzle.mock(), "a", "2026-11", id).toSQL();
    return (await client.query(sql, params)).rows;
  }
  for (const id of ["rival", "bot", "closed", "past", "unknown"]) {
    assert.deepEqual(await withdraw(id), [], id);
  }
  assert.deepEqual(await withdraw("active"), [{ id: "active", handle: "Alice" }]);
  assert.deepEqual(await withdraw("active"), []);
  assert.deepEqual(await withdraw("legacy"), [{ id: "legacy", handle: "Alice" }]);
  const remaining = await client.query("SELECT id FROM arena_portfolios ORDER BY id");
  assert.deepEqual(remaining.rows.map(row => row.id), ["bot", "closed", "past", "rival"]);
});

test("roundWeightsToHundred always sums to 100 using largest remainder", () => {
  const sixEqual = roundWeightsToHundred([16.6667, 16.6667, 16.6667, 16.6667, 16.6667, 16.6667]);
  assert.equal(sixEqual.reduce((a, b) => a + b, 0), 100);
  assert.deepEqual(sixEqual, [17, 17, 17, 17, 16, 16]);

  const sevenEqual = roundWeightsToHundred(Array(7).fill(100 / 7));
  assert.equal(sevenEqual.reduce((a, b) => a + b, 0), 100);
  assert.deepEqual(sevenEqual, [15, 15, 14, 14, 14, 14, 14]);
});
