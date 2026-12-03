import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Client } from "pg";

const url = process.env.AMBER_TEST_POSTGRES_URL;

test("repairs only known listed-share units and is safe to apply twice", { skip: !url }, async () => {
  const parsed = new URL(url!);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname), "The repair test requires local Postgres.");
  const client = new Client({ connectionString: url });
  const schema = "share_repair_" + randomUUID().replaceAll("-", "");
  await client.connect();
  try {
    await client.query('CREATE SCHEMA "' + schema + '"');
    await client.query('SET search_path TO "' + schema + '"');
    await client.query([
      "CREATE TABLE companies(ticker text PRIMARY KEY, cik text, price double precision, price_as_of date, market_cap double precision, quarterly_financials jsonb, last_filing_accession text, last_filing_date text, updated_at timestamptz)",
      "CREATE TABLE annual_financials(ticker text, fiscal_year text, period_end_date text, diluted_shares double precision)",
      "CREATE TABLE search_index_snapshots(id integer)",
      "INSERT INTO search_index_snapshots VALUES (1)",
      "INSERT INTO companies VALUES ('GSK','0001131399',50.6,'2026-12-02',218362,'[]','old','2026-03-06',now()), ('EMBJ','0001355444',19.79,'2026-12-02',3622,'[{\"fiscalYear\":\"26Q3\",\"dilutedShares\":181}]','annual','2026-03-30',now()), ('SNDK','0002023554',90.07,'2026-12-02',102528,'[{\"fiscalYear\":\"26Q1\",\"dilutedShares\":156,\"revenue\":3025}]','0001628280-26-068601','2026-10-30',now()), ('TS','0000000000',58.37,'2026-12-02',62572,'[]','old','2026-03-01',now()), ('JD','0001549802',25.57,'2026-12-02',76147,'[]','newer','2026-12-03',now())",
      "INSERT INTO annual_financials VALUES ('GSK','FY25','2025-12-31',4117), ('EMBJ','FY25','2025-12-31',183), ('EMBJ','FY24','2024-12-31',184), ('SNDK','FY26','2026-07-03',155), ('SNDK','TTM',NULL,154), ('TS','FY25','2025-12-31',1056), ('JD','FY25','2025-12-31',2978)",
    ].join(";"));
    const migration = readFileSync(new URL("../drizzle/0042_repair_listed_share_units.sql", import.meta.url), "utf8");
    const read = async () => ({
      companies: (await client.query("SELECT ticker, market_cap, quarterly_financials FROM companies ORDER BY ticker")).rows,
      annuals: (await client.query("SELECT * FROM annual_financials ORDER BY ticker, fiscal_year")).rows,
      cache: (await client.query("SELECT count(*)::int AS n FROM search_index_snapshots")).rows[0].n,
    });
    await client.query(migration);
    const once = await read();
    assert.deepEqual(once.companies.map(row => [row.ticker, row.market_cap]), [
      ["EMBJ", 14304], ["GSK", 102907], ["JD", 76147], ["SNDK", 102528], ["TS", 62572],
    ]);
    assert.deepEqual(once.annuals.map(row => [row.ticker, row.fiscal_year, row.diluted_shares]), [
      ["EMBJ", "FY24", 736], ["EMBJ", "FY25", 732], ["GSK", "FY25", 2058.5], ["JD", "FY25", 1489],
      ["SNDK", "FY26", 1240], ["SNDK", "TTM", 1232], ["TS", "FY25", 1056],
    ]);
    assert.deepEqual(once.companies[0].quarterly_financials, [
      { fiscalYear: "26Q3", dilutedShares: 181 },
    ]);
    assert.deepEqual(once.companies[3].quarterly_financials, [
      { fiscalYear: "26Q1", dilutedShares: 1248, revenue: 3025 },
    ]);
    assert.equal(once.cache, 0);
    await client.query(migration);
    assert.deepEqual(await read(), once);
    await client.query("UPDATE companies SET price_as_of = '2026-11-13', market_cap = 3622 WHERE ticker = 'EMBJ'");
    await client.query("UPDATE annual_financials SET diluted_shares = 183 WHERE ticker = 'EMBJ' AND fiscal_year = 'FY25'");
    await client.query(migration);
    assert.equal((await client.query("SELECT market_cap FROM companies WHERE ticker = 'EMBJ'")).rows[0].market_cap, 3622);
    assert.equal((await client.query("SELECT diluted_shares FROM annual_financials WHERE ticker = 'EMBJ' AND fiscal_year = 'FY25'")).rows[0].diluted_shares, 183);
  } finally {
    await client.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
    await client.end();
  }
});
