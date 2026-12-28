import { expect, test } from "./fixtures";

test("a shared market snapshot isolates symbols and refreshes on targeted filing updates", async ({ db, request }) => {
  const purge = async () => {
    const response = await request.post("/api/revalidate", {
      headers: { Authorization: "Bearer local-fixture-purge" },
      data: { scope: "filings", tickers: ["ZZTESTB"] },
    });
    expect(response.ok()).toBe(true);
  };
  const history = async (ticker: string) => {
    const response = await request.get("/api/compare-history?tickers=" + ticker);
    expect(response.ok()).toBe(true);
    return (await response.json()).series;
  };
  await db.query(`
    INSERT INTO companies (ticker, cik, name, exchange, sector, tagline, price, market_cap,
      cash_and_equiv, total_debt, last_filing_type, last_filing_date, last_filing_period_end,
      last_filing_accession, default_dcf, is_active)
    SELECT ticker, '0000000000', ticker, 'NYSE', 'Software', '', 10, 100, 0, 0, '10-K',
      '2026-02-01', '2025-12-31', 'fixture', '{}', false
    FROM unnest(ARRAY['ZZTESTA', 'ZZTESTB']) AS ticker;
    INSERT INTO annual_financials (id, ticker, fiscal_year, sort_order, revenue, operating_cash_flow,
      capex, sbc, buybacks, diluted_shares)
    VALUES ('ZZTESTA:FY25','ZZTESTA','FY25',1,120,50,10,5,0,10),
           ('ZZTESTB:FY25','ZZTESTB','FY25',1,240,50,10,5,0,10);
  `);
  try {
    await purge();
    expect(await history("ZZTESTA")).toMatchObject([{ ticker: "ZZTESTA", points: [{ revenue: 120 }] }]);
    await db.query("UPDATE annual_financials SET revenue = 360 WHERE ticker = 'ZZTESTB'");
    expect(await history("ZZTESTB")).toMatchObject([{ ticker: "ZZTESTB", points: [{ revenue: 240 }] }]);
    await purge();
    expect(await history("ZZTESTB")).toMatchObject([{ ticker: "ZZTESTB", points: [{ revenue: 360 }] }]);
  } finally {
    await db.query("DELETE FROM companies WHERE ticker IN ('ZZTESTA', 'ZZTESTB')");
    await purge();
  }
});
