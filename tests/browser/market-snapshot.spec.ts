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

test("warming after a purge serves later company and filing reads from cache", async ({ db, request }) => {
  const revalidate = async (data: object) => {
    const response = await request.post("/api/revalidate", {
      headers: { Authorization: "Bearer local-fixture-purge" }, data,
    });
    expect(response.ok()).toBe(true);
    return response.json();
  };
  const revenue = async () => (await (await request.get("/api/compare-history?tickers=AUDP")).json()).series[0].points[0].revenue;
  const { rows: [filing] } = await db.query("SELECT id, headline FROM filing_diffs WHERE ticker = 'AAPL' ORDER BY id LIMIT 1");
  const { rows: [year] } = await db.query("SELECT id, revenue FROM annual_financials WHERE ticker = 'AUDP' AND fiscal_year <> 'TTM' ORDER BY sort_order LIMIT 1");

  await revalidate({ scope: "filings", tickers: ["AAPL"] });
  expect((await revalidate({ scope: "warm" })).groups).toBeGreaterThan(0);
  try {
    await db.query("UPDATE annual_financials SET revenue = 1 WHERE id = $1", [year.id]);
    await db.query("UPDATE filing_diffs SET headline = 'Changed after warming' WHERE id = $1", [filing.id]);
    expect(await revenue()).toBe(year.revenue);
    const page = await request.get(`/filings/${encodeURIComponent(filing.id)}`);
    expect(page.ok()).toBe(true);
    expect(await page.text()).not.toContain("Changed after warming");
  } finally {
    await db.query("UPDATE annual_financials SET revenue = $2 WHERE id = $1", [year.id, year.revenue]);
    await db.query("UPDATE filing_diffs SET headline = $2 WHERE id = $1", [filing.id, filing.headline]);
    await revalidate({ scope: "filings", tickers: ["AAPL"] });
  }
});

test("warming after a purge serves a new filing and its weekly recap from cache", async ({ db, request }) => {
  const revalidate = async (data: object) => {
    const response = await request.post("/api/revalidate", {
      headers: { Authorization: "Bearer local-fixture-purge" }, data,
    });
    expect(response.ok()).toBe(true);
  };
  const { rows: [filing] } = await db.query("SELECT id FROM filing_diffs WHERE ticker = 'AAPL' ORDER BY id LIMIT 1");
  // Caches AAPL's disclosures before the new filing exists.
  expect((await request.get(`/filings/${encodeURIComponent(filing.id)}`)).ok()).toBe(true);
  const now = new Date();
  const filed = now.toISOString().slice(0, 10);
  const monday = new Date(now.getTime() - ((now.getUTCDay() + 6) % 7) * 86_400_000).toISOString().slice(0, 10);
  const id = "aapl-warmed-filing";
  const headline = "Published before warming";
  await db.query(`INSERT INTO filing_diffs SELECT (jsonb_populate_record(f, jsonb_build_object(
    'id', $1::text, 'headline', $3::text, 'filing_date', $4::text, 'materiality', 'High'))).*
    FROM filing_diffs f WHERE id = $2`, [id, filing.id, headline, filed]);
  try {
    await revalidate({ scope: "filings", tickers: ["AAPL"] });
    await revalidate({ scope: "warm" });
    await db.query("DELETE FROM filing_diffs WHERE id = $1", [id]);
    // Only the warmed entries still hold the filing.
    for (const path of [`/filings/${id}`, `/research/weekly/${monday}`]) {
      const page = await request.get(path);
      expect(page.ok(), path).toBe(true);
      expect(await page.text(), path).toContain(headline);
    }
  } finally {
    await db.query("DELETE FROM filing_diffs WHERE id = $1", [id]);
    await revalidate({ scope: "filings", tickers: ["AAPL"] });
  }
});

test("a filing published after its group was cached still opens", async ({ db, request }) => {
  const { rows: [filing] } = await db.query("SELECT id FROM filing_diffs WHERE ticker = 'AAPL' ORDER BY id LIMIT 1");
  expect((await request.get(`/filings/${encodeURIComponent(filing.id)}`)).ok()).toBe(true);
  const id = "aapl-published-later";
  await db.query(`INSERT INTO filing_diffs SELECT (jsonb_populate_record(f, jsonb_build_object(
    'id', $1::text, 'headline', 'Published after caching'))).* FROM filing_diffs f WHERE id = $2`, [id, filing.id]);
  try {
    const page = await request.get(`/filings/${id}`);
    expect(page.ok()).toBe(true);
    expect(await page.text()).toContain("Published after caching");
  } finally {
    await db.query("DELETE FROM filing_diffs WHERE id = $1", [id]);
  }
});
