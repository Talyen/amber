import { readFile } from "node:fs/promises";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { accountHeaders, expect, test } from "./fixtures";
import { ArenaBenchmarkCard } from "../../src/components/ArenaScorecardActions";

test("a bank portfolio shows its covered metrics and exports every holding", async ({ db, page }) => {
  test.skip(!process.env.AMBER_TEST_POSTGRES_URL, "Requires disposable local Postgres.");
  const tickers = ["JPM", "WFC", "BAC", "GS", "MS", "AXP", "SCHW"];
  const title = "International financial institutions and specialty banking";
  const thesis = "Investing in durable bank earnings through the business cycle. ".repeat(3).trim() + " End of thesis.";
  await db.query(`
    INSERT INTO companies (ticker, cik, name, exchange, sector, tagline, price, market_cap,
      cash_and_equiv, total_debt, last_filing_type, last_filing_date, last_filing_period_end,
      last_filing_accession, default_dcf, is_active)
    SELECT ticker, ticker, ticker, 'NYSE', 'Banks', '', 100, 10000, 0, 0, '10-K',
      '2026-01-15', '2025-12-31', 'fixture', '{}', false FROM unnest($1::text[]) ticker
    ON CONFLICT DO NOTHING`, [tickers]);
  await db.query("DELETE FROM arena_portfolios WHERE id = 'bank-scorecard'");
  await db.query(`INSERT INTO arena_portfolios (id, handle, title, thesis, period_key, locked_at, final_return_pct)
    VALUES ('bank-scorecard', 'BankBot', $1, $2, '2026-01', '2026-01-01', 0)`, [title, thesis]);
  await db.query(`INSERT INTO arena_positions (id, portfolio_id, ticker, weight_pct, entry_price)
    SELECT 'bank-scorecard:' || ticker, 'bank-scorecard', ticker, 100.0/7, 100 FROM unnest($1::text[]) ticker`, [tickers]);
  await page.goto("/arena/bank-scorecard");
  await expect(page.getByText("Weighted SBC Burden", { exact: true })).toBeVisible();
  await expect(page.getByText("Weighted True FCF margin", { exact: true })).toHaveCount(0);
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: undefined }));
  await page.getByRole("button", { name: "Share Link" }).click();
  const manual = page.getByRole("textbox", { name: "Copy this scorecard link" });
  await expect(manual).toHaveValue(page.url());
  expect(await manual.evaluate(input => (input as HTMLInputElement).selectionEnd)).toBe(page.url().length);
  const drawn = new Map<string, number>();
  await page.exposeFunction("captureScorecardText", (text: string, y: number) => { drawn.set(text, y); });
  await page.evaluate(() => {
    const draw = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (...args) {
      void (window as unknown as { captureScorecardText: (s: string, y: number) => void }).captureScorecardText(args[0], args[2]);
      return draw.apply(this, args);
    };
  });
  const exportButton = page.getByRole("button", { name: "Download scorecard PNG" });
  await page.evaluate(() => {
    const original = HTMLCanvasElement.prototype.toDataURL;
    HTMLCanvasElement.prototype.toDataURL = function () {
      HTMLCanvasElement.prototype.toDataURL = original;
      throw new Error("PNG unavailable");
    };
  });
  await exportButton.click();
  await expect(page.getByRole("alert").filter({ hasText: "Could not export the scorecard PNG" })).toBeVisible();
  const downloading = page.waitForEvent("download");
  await exportButton.click();
  const png = await readFile((await (await downloading).path())!);
  const height = png.readUInt32BE(20);
  const text = [...drawn.keys()].join(" ");
  expect(text).toContain(title);
  expect(text).toContain(thesis);
  const lastLine = [...drawn.keys()].find(line => line.endsWith("End of thesis."))!;
  expect(drawn.get(lastLine)).toBeLessThan(drawn.get("HOLDINGS & PERFORMANCE")!);
  for (const ticker of tickers) {
    expect(drawn.get(ticker)).toBeGreaterThan(0);
    expect(drawn.get(ticker)).toBeLessThan(height - 60);
  }
});

test("enabling watchlist alerts includes the 51st company and tolerates a retry", async ({ db, request }) => {
  test.skip(!process.env.AMBER_TEST_POSTGRES_URL || process.env.AMBER_TEST_DIGEST_RESEND !== "1",
    "Requires disposable local Postgres and the simulated sender.");
  // Reset just these synthetic issuers and their dependent alerts on worker retries.
  await db.query("DELETE FROM companies WHERE ticker IN (SELECT 'AL'||n FROM generate_series(1,51) n)");
  await db.query(`INSERT INTO companies (ticker, cik, name, exchange, sector, tagline, price, market_cap,
      cash_and_equiv, total_debt, last_filing_type, last_filing_date, last_filing_period_end,
      last_filing_accession, default_dcf, is_active)
    SELECT 'AL'||n, n::text, 'Alert Fixture', 'NYSE', 'Financials', '', 100, 10000, 0, 0, '10-K',
      '2026-01-15', '2025-12-31', 'fixture', '{}', false FROM generate_series(1,51) n`);
  await db.query(`INSERT INTO user_watchlists (id, user_id, ticker)
    SELECT 'reader:AL'||n, 'reader', 'AL'||n FROM generate_series(1,51) n`);
  const headers = accountHeaders("reader");
  const batch = () => request.post("/api/alerts", { headers, data: { scope: "watchlist" } });
  const results = await Promise.all([batch(), batch()]);
  for (const result of results) expect(result.ok(), await result.text()).toBe(true);
  const tickers = Array.from({ length: 51 }, (_, i) => "AL" + (i + 1));
  const responses = await Promise.all(results.map(result => result.json()));
  expect([...new Set(responses.flatMap(response => response.added))].sort()).toEqual(tickers.sort());
  expect(await (await batch()).json()).toMatchObject({ added: [] });
  expect((await (await request.get("/api/alerts", { headers })).json()).tickers.sort()).toEqual(tickers);
});

test("Arena return bars share a zero baseline and a flat return has zero width", async ({ page }) => {
  for (const [portfolioReturnPct, spyReturnPct, verdict] of [
    [-2, 6, "Trailing the S&P 500 by 8.00 percentage points"], [0, 0, "Matched the S&P 500"],
  ] as const) {
    await page.setContent(renderToStaticMarkup(createElement(ArenaBenchmarkCard, {
      portfolioReturnPct, spyReturnPct, periodLabel: "2026-11",
    })));
    await expect(page.getByText(verdict)).toBeVisible();
    const bars = page.locator("div[style*='width']");
    await expect(bars).toHaveCount(2);
    const [portfolio, benchmark] = await bars.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()));
    if (portfolioReturnPct === 0) {
      expect([portfolio.width, benchmark.width]).toEqual([0, 0]);
    } else {
      expect(portfolio.width).toBeGreaterThan(0);
      expect(portfolio.right).toBeCloseTo(benchmark.left, 1);
      expect(benchmark.width).toBeCloseTo(3 * portfolio.width, 1);
    }
  }
});
