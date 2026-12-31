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

test("correct an invalid paste, apply fractional weights and reopen the portfolio", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/portfolio?h=AAPL:100");
  await page.getByRole("button", { name: "Import", exact: true }).click();
  const input = page.getByRole("textbox", { name: "Quick paste portfolio tickers" });
  const apply = page.getByRole("button", { name: "Apply Portfolio" });
  await input.fill("NVDA 60%, MSDT 40%");
  await apply.click();
  await expect(input).toHaveValue("NVDA 60%, MSDT 40%");
  await expect(page.getByText(/could not import.*MSDT/i)).toBeVisible();
  await expect(page.getByLabel("AAPL relative weight")).toHaveValue("100");

  await page.evaluate(() => navigator.clipboard.writeText("NVDA .5%\nMSFT 99.5%"));
  await input.selectText();
  await input.press("ControlOrMeta+v");
  await apply.click();
  const nvda = page.getByRole("slider", { name: "NVDA relative weight" });
  const msft = page.getByRole("slider", { name: "MSFT relative weight" });
  await expect(nvda).toHaveValue("0.5");
  await expect(msft).toHaveValue("99.5");
  await expect(page.getByLabel("AAPL relative weight")).toHaveCount(0);
  await page.reload();
  await expect(nvda).toHaveValue("0.5");
  await expect(msft).toHaveValue("99.5");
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

test("the market's next filing windows match the first six issuers in its calendar", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2027-01-15T12:00:00Z"));
  await page.goto("/feed");
  // The server preview uses the build date until the client renders the fixed edition.
  await expect(page.getByText(/Jan 15, 2027/).first()).toBeVisible();
  const preview = page.locator("section").filter({
    has: page.getByRole("heading", { name: "Next filing window" }),
  }).last().getByRole("link");
  await expect(preview).toHaveCount(6);
  const links = await preview.evaluateAll(nodes => nodes.map(node => node.getAttribute("href")));
  const tab = page.getByRole("button", { name: /^Upcoming \(\d+\)/ });
  await page.getByRole("button", { name: /^Calendar/ }).click();
  await expect(tab).toHaveAttribute("aria-pressed", "true");
  const expected = Number((await tab.innerText()).match(/\d+/)?.[0]);
  expect(expected).toBeGreaterThan(60);
  const calendar = page.getByRole("region", { name: "Upcoming SEC filing calendar" });
  await expect(calendar.locator("tbody tr")).toHaveCount(expected);
  expect(await calendar.getByRole("link").evaluateAll(nodes => nodes.slice(0, 6).map(node => node.getAttribute("href")))).toEqual(links);
});

test("switch filing topics, clear the filter and expand the matching stories", async ({ page }) => {
  await page.goto("/feed");
  const filters = page.getByRole("navigation", { name: "Feed sections" });
  await filters.getByRole("button", { name: /Filings & 8-Ks/ }).click();
  const articles = page.getByRole("article");
  const headings = articles.getByRole("heading", { level: 3 });
  await expect(headings.first()).toBeVisible();
  const headlines = await headings.allTextContents();
  await page.getByRole("button", { name: /Leadership & Comp/ }).click();
  await expect(page.getByRole("heading", { name: "SEC Filings / Leadership & Comp" })).toBeVisible();
  await filters.getByRole("button", { name: "All", exact: true }).click();
  await expect(filters.getByRole("button", { name: "All", exact: true })).toHaveAttribute("aria-pressed", "true");
  await filters.getByRole("button", { name: /Filings & 8-Ks/ }).click();
  await expect(headings).toHaveText(headlines);
  await page.getByRole("button", { name: /^Margins & Demand/ }).click();
  await expect(page.getByRole("heading", { name: "SEC Filings / Margins & Demand" })).toBeVisible();
  const before = await articles.count();
  expect(before).toBeGreaterThan(0);
  const more = page.getByRole("button", { name: /^Show more SEC changes/ });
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

test("a shared market filter restores on a phone and its empty result can be reset", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/?market=Global");
  await expect(page.getByRole("combobox", { name: "Market" })).toHaveValue("Global");
  await expect(page.getByText("No companies match the active filters.")).toBeVisible();
  await page.getByRole("button", { name: "Reset filters" }).click();
  await expect(page).not.toHaveURL(/market=/);
  await expect(page.getByRole("link", { name: /AAPL/ }).first()).toBeVisible();
});
