import { expect, test } from "@playwright/test";

test("adding an exact ticker works in comparison and portfolio pickers", async ({ page }) => {
  await page.goto("/compare?t=MSFT");
  const compare = page.getByRole("textbox", { name: "Add company to comparison" });
  await compare.fill("V");
  await compare.press("Enter");
  await expect(page.getByRole("button", { name: "Remove V", exact: true })).toBeVisible();

  await page.goto("/portfolio?h=MSFT:100");
  await expect(page.getByRole("slider", { name: "MSFT relative weight" })).toHaveValue("100");
  const portfolio = page.getByRole("textbox", { name: "Add ticker to portfolio" });
  await portfolio.fill("V");
  await expect(page.getByRole("button", { name: /^V Visa/i })).toBeVisible();
  await portfolio.press("Enter");
  await expect(page.getByRole("slider", { name: "V relative weight", exact: true })).toBeVisible();
});

test("the gross margin chart includes fiscal years with reported losses", async ({ page }) => {
  await page.goto("/t/RIVN");
  const chart = page.getByRole("img", { name: /RIVN multi-year gross margin/ });
  await expect(chart.locator('circle[fill="var(--amber)"]')).toHaveCount(5);
});

test("bank valuation pages exclude operating-company cash-flow and EV charts", async ({ page }) => {
  await page.goto("/t/JPM/valuation");
  await expect(page.getByRole("heading", { name: /Price vs. Revenue \/ Share/ })).toBeVisible();
  await expect(page.getByRole("heading", { name: /Historical valuation bands \(EV|Price vs. True FCF/ })).toHaveCount(0);
});

test("public insider signal links open the company's Insiders tab", async ({ request, page }) => {
  const res = await request.get("/api/v1/signals?type=insiders&limit=1");
  expect(res.ok()).toBe(true);
  const { insider_buys: [buy] } = await res.json();
  const url = new URL(buy.url);
  await page.goto(url.pathname + url.search);
  await expect(page.getByRole("tab", { name: /Insiders/ })).toHaveAttribute("aria-selected", "true");
});

test("shared screens retain sectors with fewer covered companies", async ({ page }) => {
  await page.goto("/?sector=Financials&rotce=14");
  const sector = page.getByRole("combobox", { name: "Sector", exact: true });
  await expect(sector).toHaveValue("Financials");
  await expect(sector.getByRole("option", { name: "Real Estate & REITs" })).toHaveCount(1);
});

test("bank rows in the sector table withhold the operating cash metric", async ({ page }) => {
  await page.goto("/sectors/fintech-and-data");
  const bank = page.getByRole("row").filter({ has: page.locator('a[href="/t/JPM"]') });
  await expect(bank.locator('[data-label="True FCF"]')).toHaveText("N/A");
});

test("a sector map's workspace link remains reachable after leaving its bubble", async ({ page }) => {
  await page.goto("/sectors/semiconductors");
  const plot = page.getByRole("img", { name: /scatter plot/ });
  await plot.locator("circle").first().hover();
  const link = page.getByRole("link", { name: "Open workspace" });
  await expect(link).toBeVisible();
  const target = new URL((await link.getAttribute("href"))!, page.url());
  await plot.hover({ position: { x: 2, y: 2 } });
  await link.click({ timeout: 3000 });
  await expect(page).toHaveURL(target.href);
});

test("the visible homepage search responds to its advertised keyboard shortcut", async ({ page }) => {
  await page.goto("/");
  const trigger = page.getByRole("button", { name: /Search \d+ SEC-verified companies/ });
  await trigger.click();
  await page.getByRole("button", { name: "Close search", exact: true }).click();
  await expect(page.getByRole("button", { name: "Search tickers", exact: true })).toHaveCount(0);
  await page.keyboard.press("Control+k");
  await expect(page.getByRole("dialog", { name: "Search companies" })).toBeVisible();
  await page.keyboard.press("Control+k");
  await expect(page.getByRole("dialog", { name: "Search companies" })).toHaveCount(0);
});

test("sector map divides priced-in growth at the sector's displayed median", async ({ page, request }) => {
  await page.goto("/sectors/semiconductors");
  const chart = page.getByRole("img", { name: /scatter plot/ });
  const points = await chart.locator("a").evaluateAll(links => links.map(link => ({
    ticker: link.getAttribute("href")!.split("/").pop()!,
    x: Number(link.querySelector("circle")!.getAttribute("cx")),
  })));
  const entries: { ticker: string; impliedCagr: number | null }[] = await (await request.get("/api/search-index")).json();
  const growth = (ticker: string) => entries.find(e => e.ticker === ticker)!.impliedCagr!;
  const left = points.reduce((a, b) => a.x < b.x ? a : b);
  const right = points.reduce((a, b) => a.x > b.x ? a : b);
  const crossX = Number(await chart.locator("line").first().getAttribute("x1"));
  const crossGrowth = growth(left.ticker) + (crossX - left.x) / (right.x - left.x) * (growth(right.ticker) - growth(left.ticker));
  const display = await page.getByText("Median Priced-In 10Y", { exact: true }).locator("..").innerText();
  expect(crossGrowth.toFixed(1) + "%/yr").toBe(display.trim().split("\n").at(-1));
});

test("a sector table sorts by any column and the map switches to revenue growth against stock compensation", async ({ page }) => {
  await page.goto("/sectors/semiconductors");
  const table = page.getByRole("table");
  const header = table.getByRole("columnheader", { name: "Stock Comp %" });
  await header.getByRole("button").click();
  await expect(header).toHaveAttribute("aria-sort", "descending");
  const read = async () => (await table.locator('tbody [data-label="Stock Comp %"]').allInnerTexts()).map(parseFloat);
  const descending = await read();
  expect(descending).toEqual([...descending].sort((a, b) => b - a));
  await header.getByRole("button").click();
  await expect(header).toHaveAttribute("aria-sort", "ascending");
  const ascending = await read();
  expect(ascending).toEqual([...ascending].sort((a, b) => a - b));

  const axes = page.getByRole("group", { name: "Map axes" });
  await axes.getByRole("button", { name: "Growth vs. SBC" }).click();
  await expect(axes.getByRole("button", { name: "Growth vs. SBC" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("img", { name: /scatter plot of Revenue growth vs\. stock compensation/ })).toBeVisible();
  await expect(page.getByRole("img", { name: /scatter plot/ })).toContainText("FASTER GROWTH, LESS STOCK COMP");
});
