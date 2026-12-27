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
  await page.getByRole("button", { name: "Import", exact: true }).click();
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
  await expect(page.getByRole("button", { name: /My watchlist/ })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("heading", { name: "Next filing window" })).toHaveCount(0);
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
  await expect(chart.getByText("Net income", { exact: true })).toHaveCount(0);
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
  await expect(page.getByRole("heading", { name: /Revenue breakdown/ })).toContainText(label);
});

test("Quick Paste retains a fractional holding written with a leading decimal point", async ({ page }) => {
  await page.goto("/portfolio?h=AAPL:100");
  await page.getByRole("button", { name: "Import", exact: true }).click();
  await page.getByRole("textbox", { name: "Quick paste portfolio tickers" }).fill("NVDA .5%, MSFT 99.5%");
  await page.getByRole("button", { name: "Apply Portfolio" }).click();
  await expect(page.getByRole("slider", { name: "MSFT relative weight" })).toHaveValue("99.5");
  await expect(page.getByRole("slider", { name: "NVDA relative weight" })).toHaveValue("0.5");
});

test("the market's next filing windows match the first six issuers in its calendar", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2027-01-15T12:00:00Z"));
  await page.goto("/feed");
  const preview = page.getByRole("heading", { name: "Next filing window" }).locator("../..").getByRole("link");
  await expect(preview).toHaveCount(6);
  const links = await preview.evaluateAll(nodes => nodes.map(node => node.getAttribute("href")));
  await page.getByRole("button", { name: /^Upcoming \(/ }).click();
  const calendar = page.getByRole("region", { name: "Upcoming SEC filing calendar" });
  expect(await calendar.getByRole("link").evaluateAll(nodes => nodes.slice(0, 6).map(node => node.getAttribute("href")))).toEqual(links);
});

test("the filing topic expansion count reflects matching articles", async ({ page }) => {
  await page.goto("/feed");
  await page.getByRole("button", { name: /^Filings & 8-Ks/ }).click();
  await page.getByRole("button", { name: /^Margins & Demand/ }).click();
  const section = page.getByRole("heading", { name: "SEC Filings / Margins & Demand" }).locator("xpath=ancestor::section[1]");
  const articles = section.getByRole("article");
  const before = await articles.count();
  expect(before).toBeGreaterThan(0);
  const more = section.getByRole("button", { name: /^Show more SEC changes/ });
  if (before < 6) {
    await expect(more).toHaveCount(0);
  } else if (await more.count()) {
    const extra = Number((await more.innerText()).match(/\((\d+) more\)/)![1]);
    await more.click();
    await expect(articles).toHaveCount(before + extra);
  }
});

test("a failed company list request preserves the entire draft for retry", async ({ page }) => {
  const key = JSON.stringify(["amber-portfolio-draft", null, null, null]);
  const draft = JSON.stringify({
    inputMode: "weight",
    holdings: [{ ticker: "AAPL", value: 80 }, { ticker: "JPM", value: 20 }],
  });
  await page.addInitScript(({ key, draft }) => sessionStorage.setItem(key, draft), { key, draft });
  await page.route("**/api/search-index/portfolio", route => route.fulfill({ status: 503 }), { times: 1 });
  await page.goto("/portfolio");
  await expect(page.getByRole("main").getByRole("alert")).toHaveText("Could not load the company list.");
  await expect(page.getByRole("slider", { name: "AAPL relative weight" })).toHaveCount(0);
  expect(await page.evaluate(key => sessionStorage.getItem(key), key)).toBe(draft);
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.getByRole("slider", { name: "JPM relative weight" })).toHaveValue("20");
  await expect(page.getByRole("slider", { name: "AAPL relative weight" })).toHaveValue("80");
});

test("an empty company list cannot replace holdings with a partial CSV import", async ({ page }) => {
  await page.route("**/api/search-index/portfolio", route => route.fulfill({ json: { entries: [] } }));
  await page.goto("/portfolio?h=NVDA:100");
  await page.getByRole("button", { name: "Import", exact: true }).click();
  const upload = page.locator('input[type="file"]');
  const file = { name: "positions.csv", mimeType: "text/csv", buffer: Buffer.from("Ticker,% of Acct\nAAPL,80%\nJPM,20%") };
  await upload.setInputFiles(file);
  await expect(page.getByText(/Could not load the company list/)).toBeVisible();
  await expect(page.getByRole("slider", { name: "NVDA relative weight" })).toHaveValue("100");
  await page.unroute("**/api/search-index/portfolio");
  await upload.setInputFiles(file);
  await expect(page.getByRole("slider", { name: "JPM relative weight" })).toHaveValue("20");
});
