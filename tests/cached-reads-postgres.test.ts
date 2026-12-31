import assert from "node:assert/strict";
import { test } from "node:test";
import { connectNeon, loadAppSource } from "./helpers/app-source.ts";
import { readFixtureSchema } from "./helpers/fixture-schema.ts";
import { createTestDatabase, skipWithoutPostgres } from "./helpers/postgres.ts";

const companies = [["NVDA", "Nvidia"], ["AAPL", "Apple"], ["WLA", "Willow Technologies"]]
  .map(([ticker, name]) => ({ ticker, name }));
loadAppSource({
  "@/data/repository": `export const getFundamentalsIndex = async () => ${JSON.stringify(companies)}`,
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
  connectNeon(t, client);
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
