import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { after, test } from "node:test";
import { neonConfig } from "@neondatabase/serverless";
import { readFixtureSchema } from "./helpers/fixture-schema.ts";
import { createTestDatabase, skipWithoutPostgres } from "./helpers/postgres.ts";

const companies = [["NVDA", "Nvidia"], ["AAPL", "Apple"], ["WLA", "Willow Technologies"]]
  .map(([ticker, name]) => ({ ticker, name }));
// Like Next, keep successful results and store nothing when the read throws.
const nextCache = `const stored = new Map();
export const unstable_cache = (fn, key) => async (...args) => {
  const id = JSON.stringify([key, args]);
  if (!stored.has(id)) stored.set(id, await fn(...args));
  return stored.get(id);
};`;
const modules = new Map([
  ["next/cache", nextCache],
  ["@/data/repository", `export const getFundamentalsIndex = async () => ${JSON.stringify(companies)}`],
]);
const sourceRoot = new URL("../src/", import.meta.url).href;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    const source = modules.get(specifier);
    if (source !== undefined) {
      return { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true };
    }
    const alias = specifier.startsWith("@/");
    if (!alias && !(specifier.startsWith(".") && context.parentURL?.startsWith(sourceRoot))) {
      return nextResolve(specifier, context);
    }
    const base = alias ? new URL(`../src/${specifier.slice(2)}`, import.meta.url) : new URL(specifier, context.parentURL);
    const suffix = ["", ".ts", ".tsx", "/index.ts"].find((ending) =>
      /\.\w+$/.test(base.pathname + ending) && existsSync(new URL(base.href + ending)));
    return nextResolve(base.href + (suffix ?? ""), context);
  },
});
after(() => hooks.deregister());

const originalDatabaseUrl = process.env.DATABASE_URL;
after(() => {
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

test("a trending outage is shown once but never cached", async (t) => {
  delete process.env.DATABASE_URL;
  const { getTrendingTickers } = await import("../src/lib/trending.ts");
  let online = false;
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    return online
      ? Response.json({ finance: { result: [{ quotes: [{ symbol: "WLA" }] }] } })
      : new Response(null, { status: 503 });
  });
  const tickers = async () => (await getTrendingTickers()).map(({ ticker }) => ticker);

  assert.ok(!(await tickers()).includes("WLA"));
  online = true;
  assert.ok((await tickers()).includes("WLA"));
  online = false;
  assert.ok((await tickers()).includes("WLA"));
  assert.equal(requests, 2);
});

test("weekly recaps count every notable filing and purchase in the week", { skip: skipWithoutPostgres }, async (t) => {
  const { client } = await createTestDatabase(t);
  await client.query(readFixtureSchema());
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-29T12:00:00Z") });
  await client.query(`
    insert into companies (ticker, cik, name, exchange, sector, tagline, price, market_cap, cash_and_equiv, total_debt,
      last_filing_type, last_filing_date, last_filing_period_end, last_filing_accession, default_dcf)
    values ('NVDA', '1045810', 'NVIDIA', 'NASDAQ', 'Semiconductors', '', 100, 1000, 0, 0, '10-Q', '2026-12-01', '2026-10-31', 'x', '{}');
    insert into filing_diffs (id, ticker, filing_type, filing_date, accession_number, section, category, materiality,
      headline, summary, prior_excerpt, current_excerpt, signal_note)
    select 'd' || n, 'NVDA', '10-Q', case when n <= 230 then '2026-12-15' else '2026-12-08' end, 'a', '', '',
      case when n % 10 = 0 then 'Watch' else 'High' end, 'Change', '', '', '', '' from generate_series(1, 260) n;
    insert into insider_trades (id, ticker, filing_date, insider_name, insider_title, transaction_type, shares,
      price_per_share, total_value, accession_number)
    select 'b' || n, 'NVDA', '2026-12-10', 'Buyer', 'Director', 'Buy', 1, 1, 0.5, 'a' from generate_series(1, 70) n;
  `);
  const originalNeonFetch = neonConfig.fetchFunction;
  t.after(() => { neonConfig.fetchFunction = originalNeonFetch; });
  const run = async ({ query, params }: { query: string; params: unknown[] }) => {
    const { rows, fields, command, rowCount } = await client.query({
      text: query, values: params, rowMode: "array", types: { getTypeParser: () => (value: string) => value },
    });
    return { rows, fields, command, rowCount };
  };
  neonConfig.fetchFunction = async (_url: string, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    if (!body.queries) return Response.json(await run(body));
    const results = [];
    for (const query of body.queries) results.push(await run(query));
    return Response.json({ results });
  };
  process.env.DATABASE_URL = "postgresql://fixture:fixture@fixture.example/database";
  const { getWeeklyRecapPage, getWeeklyRecapSummaries } = await import("../src/data/weekly-recaps.ts");

  assert.deepEqual((await getWeeklyRecapSummaries()).map(({ weekStart, diffCount, insiderBuyCount, totalInsiderBuyM }) =>
    [weekStart, diffCount, insiderBuyCount, totalInsiderBuyM]), [["2026-12-14", 207, 0, 0], ["2026-12-07", 27, 70, 35]]);
  const page = await getWeeklyRecapPage("2026-12-07");
  assert.equal(page?.recap.diffs.length, 27);
  assert.equal(page.recap.insiderBuys.length, 70);
  assert.equal(page.newer?.weekStart, "2026-12-14");
  assert.equal(page.older, null);
  assert.equal(await getWeeklyRecapPage("2026-12-08"), null);
  assert.equal(await getWeeklyRecapPage("2026-11-30"), null);
  assert.equal(await getWeeklyRecapPage("not-a-week"), null);
});
