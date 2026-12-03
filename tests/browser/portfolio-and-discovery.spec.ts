import { expect, test } from "@playwright/test";

test("portfolio signals include filings and buys for selected holdings", async ({ request }) => {
  const fromDatabase = Boolean(process.env.AMBER_TEST_POSTGRES_URL);
  const filingTicker = fromDatabase ? "AAPL" : "DIS";
  const buyerTicker = fromDatabase ? "MSFT" : "DIS";
  const response = await request.get(`/api/portfolio/signals?tickers=${filingTicker},${buyerTicker}`);
  expect(response.ok()).toBe(true);
  const { diffs, insiderBuys } = await response.json();
  expect(diffs).toEqual(expect.arrayContaining([expect.objectContaining({ ticker: filingTicker })]));
  expect(insiderBuys).toEqual(expect.arrayContaining([expect.objectContaining({ ticker: buyerTicker })]));
});

test("Quick Paste accepts one holding per line from a clipboard", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/portfolio?h=AAPL:100");
  await page.getByRole("button", { name: "Quick Paste" }).click();
  const input = page.getByRole("textbox", { name: "Quick paste portfolio tickers" });
  await page.evaluate(() => navigator.clipboard.writeText("NVDA 60%\nMSFT 40%"));
  await input.focus();
  await input.press("ControlOrMeta+v");
  await page.getByRole("button", { name: "Apply Portfolio" }).click();
  await expect(page.getByRole("slider", { name: "MSFT relative weight" })).toHaveValue("40");
  await expect(page.getByRole("slider", { name: "NVDA relative weight" })).toHaveValue("60");
});

test("bank search results withhold operating cash flow metrics", async ({ request }) => {
  const response = await request.get("/api/search-index/compact");
  expect(response.ok()).toBe(true);
  const rows = await response.json() as Array<{ ticker: string; trueFcf: number | null }>;
  expect(rows.find(row => row.ticker === "JPM")?.trueFcf).toBeNull();
  expect(rows.find(row => row.ticker === "MSFT")?.trueFcf).toEqual(expect.any(Number));
});

test("foreign annual filers have no quarterly projection in the watchlist feed", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-06-30T12:00:00Z"));
  await page.addInitScript(() => localStorage.setItem("amber-watchlist-v1", JSON.stringify(["BABA"])));
  await page.route("**/api/watchlist-news?*", route => route.fulfill({ json: { items: [], trending: [] } }));
  await page.goto("/feed");
  await expect(page.getByText("Watchlist Edition", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Next Filing Window" })).toHaveCount(0);
});

test("all filings counted in the full calendar can be reached", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2027-01-15T12:00:00Z"));
  await page.goto("/feed");
  const tab = page.getByRole("button", { name: /^Upcoming \(\d+\)/ });
  await tab.click();
  const expected = Number((await tab.innerText()).match(/\d+/)?.[0]);
  expect(expected).toBeGreaterThan(60);
  await expect(page.getByRole("region", { name: "Upcoming SEC filing calendar" }).locator("tbody tr")).toHaveCount(expected);
});

test("Broadcom's FY25 chart avoids a net income estimate when the figure is missing", async ({ page }) => {
  await page.goto("/embed/AVGO?chart=sankey&period=FY25");
  await page.getByRole("button", { name: "FY25", exact: true }).click();
  const chart = page.getByRole("img", { name: "AVGO proportional revenue flow diagram" });
  await expect(chart).toBeVisible();
  await expect(chart.getByText("Net Income", { exact: true })).toHaveCount(0);
});

test("historical multiples use balances from the same period", async ({ page }) => {
  await page.goto("/t/CVX/valuation");
  const chart = page.getByRole("img", { name: /CVX historical .* valuation bands/ });
  await expect(chart.getByText("FY23", { exact: true })).toBeVisible();
  await expect(chart.getByText("FY24", { exact: true })).toHaveCount(0);
  await expect(chart.getByText("FY25", { exact: true })).toHaveCount(0);
});

test("reopening the revenue chart embed preserves the selected fiscal period", async ({ page }) => {
  await page.goto("/embed/NVDA");
  const fy = page.getByRole("button", { name: /^FY\d+$/ });
  const label = await fy.innerText();
  await fy.click();
  await page.getByRole("button", { name: "Embed or share chart" }).click();
  const code = await page.getByRole("dialog").locator("pre").first().innerText();
  const src = new URL(code.match(/src="([^"]+)"/)![1].replaceAll("&amp;", "&"));
  await page.goto(src.pathname + src.search);
  await expect(page.getByRole("heading", { name: /Where Every \$1 of Revenue Goes/ })).toContainText(label);
});
