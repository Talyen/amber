import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

test("returning to Overview on a company subpage survives reloading", async ({ page }) => {
  await page.goto("/t/AAPL/sbc");
  await expect(page.locator("#tab-fcf")).toHaveAttribute("aria-selected", "true");
  await page.locator("#tab-overview").click();
  await page.reload();
  await expect(page.locator("#tab-overview")).toHaveAttribute("aria-selected", "true");
});

test("open a public screener result and refine its filters in Explore", async ({ request, page }) => {
  const response = await request.get("/api/v1/screener?sector=semiconductors&maxSbcPct=10&minMarketCapB=1");
  expect(response.ok()).toBe(true);
  const result = await response.json();
  expect(result.returned).toBeGreaterThan(0);
  const url = new URL(result.explore_url);
  await page.goto(url.pathname + url.search);
  const sector = page.getByRole("combobox", { name: "Sector", exact: true });
  await expect(sector).toHaveValue(result.companies[0].sector);
  const cap = page.getByRole("button", { name: "Mkt Cap >= $1B", exact: true });
  await expect(cap).toBeVisible();
  await page.getByRole("button", { name: "Stock Comp <= 10%", exact: true }).click();
  await expect(page).toHaveURL(link => !link.searchParams.has("sbc") &&
    link.searchParams.get("cap") === "1" && link.searchParams.get("sector") === result.companies[0].sector);
});

test("expand the complete filings feed and read the last story", async ({ page }) => {
  await page.goto("/feed");
  const filings = page.getByRole("button", { name: /^Filings & 8-Ks/ });
  await filings.click();
  const count = Number((await filings.innerText()).match(/\((\d+)\)/)?.[1]);
  expect(count).toBeGreaterThan(await page.getByRole("article").count());
  await page.getByRole("button", { name: /^Show more SEC changes/ }).click();
  const headlines = page.getByRole("article").getByRole("heading", { level: 3 });
  await expect(headlines).toHaveCount(count);
  const last = headlines.last();
  const headline = await last.innerText();
  await last.click();
  await expect(page).toHaveURL(/\/filings\//);
  await expect(page.getByRole("heading", { level: 1 })).toContainText(headline);
});

test("public insider purchase values retain their stored precision", async ({ request }) => {
  const res = await request.get("/api/v1/signals?type=insiders&limit=50");
  expect(res.ok()).toBe(true);
  const { insider_buys: buys } = await res.json() as { insider_buys: { shares: number; price_per_share: number; total_value_m: number }[] };
  // Shares and price can themselves be rounded in the underlying Form 4 data.
  const small = buys.filter(b => b.shares > 0 && b.shares <= 1000 && b.price_per_share > 0);
  expect(small.length).toBeGreaterThan(0);
  for (const trade of small) {
    expect(Math.abs(trade.shares * trade.price_per_share - trade.total_value_m * 1e6)).toBeLessThanOrEqual(505);
  }
});

test("a quarterly embed leads to the same quarter in the workspace, bridge and CSV", async ({ page }) => {
  await page.goto("/embed/COST?chart=true-fcf");
  const link = page.getByRole("link", { name: /Interactive model on/ });
  const quarterly = page.getByRole("button", { name: /^Quarterly/ });
  await quarterly.click();
  await expect(link).toHaveAttribute("href", /\/t\/COST\/sbc\?cadence=quarterly$/);
  const target = new URL((await link.getAttribute("href"))!);
  await page.getByRole("button", { name: "Annual", exact: true }).click();
  await expect(link).toHaveAttribute("href", /\/t\/COST\/sbc$/);

  await page.goto(target.pathname + target.search);
  const ledger = page.getByRole("region", { name: /COST Quarterly ledger/ });
  const periods = ledger.getByRole("rowheader");
  await expect(periods.first()).toBeVisible();
  const quarter = await periods.first().innerText();
  await expect(page.getByText("Period", { exact: true }).locator("..")).toContainText(quarter);
  await expect(page.getByRole("heading", { name: /^True FCF bridge/ })).toHaveText(`True FCF bridge (${quarter})`);
  const revenue = await ledger.locator('[data-label="Revenue"]').first().innerText();
  const growth = revenue.match(/([+-]?\d+)%/);
  expect(growth, revenue).not.toBeNull();

  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export CSV", exact: true }).click();
  const file = await download;
  const csv = await readFile(await file.path(), "utf8");
  const [header, ...rows] = csv.trim().split("\n").map(line => line.split(","));
  expect(rows.map(row => row[header.indexOf("Period")])).toEqual(await periods.allInnerTexts());
  expect(rows.every(row => row[header.indexOf("Ticker")] === "COST")).toBe(true);
  const column = header.indexOf("YoY Revenue Growth (%)");
  expect(column).toBeGreaterThanOrEqual(0);
  expect(rows[0][column]).not.toBe("");
  expect(Number(rows[0][column])).toBeCloseTo(Number(growth![1]), 0);
});

test("rankings and widget builder render live company controls and update output", async ({ page }) => {
  await page.goto("/rankings");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.locator('a[href^="/rankings/"]').first().click();
  await expect(page).toHaveURL(/\/rankings\/.+/);
  await expect(page.locator('a[href^="/t/"]').first()).toBeVisible();

  await page.goto("/widgets");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  const iframe = page.locator("iframe").first();
  await expect(iframe).toBeVisible();
  await expect(iframe).toHaveAttribute("src", /\/embed\//);
});

test("filing category counts reflect the selected filing form", async ({ page }) => {
  await page.goto("/t/REG/filings");
  await page.getByRole("button", { name: "8-K", exact: true }).click();
  const panel = page.getByRole("tabpanel");
  const cards = panel.locator("article");
  await expect(cards.first()).toBeVisible();
  await expect(cards.getByText(/^(?:10-K|10-Q|DEF 14A)$/)).toHaveCount(0);
  await expect(panel.getByRole("button", { name: /^All\s*\d+$/ })).toHaveText("All" + await cards.count());
});

test("the sector stock compensation median covers all companies reporting that metric", async ({ page, request }) => {
  await page.goto("/sectors/fintech-and-data");
  const bank = page.getByRole("row").filter({ has: page.locator('a[href="/t/JPM"]') });
  await expect(bank.locator('[data-label="True FCF"]')).toHaveText("N/A");
  const sector = await page.getByRole("heading", { level: 1 }).innerText();
  const entries: { sector: string; sbcPctRevenue: number }[] = await (await request.get("/api/search-index")).json();
  const values = entries.filter(e => e.sector === sector).map(e => e.sbcPctRevenue).sort((a, b) => a - b);
  const median = (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2;
  await expect(page.getByText("Median Stock Comp %", { exact: true }).locator("..")).toContainText(median.toFixed(1) + "%");
});

test("selecting a historical cash-flow period updates its detailed bridge", async ({ page }) => {
  await page.goto("/t/COST/sbc");
  const period = page.locator('g[aria-label*=": Reported FCF"]').first();
  await period.focus();
  const label = (await period.getAttribute("aria-label"))!.split(":")[0];
  await expect(page.getByRole("heading", { name: /True FCF bridge/ })).toHaveText(`True FCF bridge (${label})`);
});

test("clearing an unmatched query preserves the lens and keeps panels exclusive", async ({ page }) => {
  await page.goto("/");
  const lens = page.getByRole("button", { name: /Cash Machines/ }).first();
  await lens.click();
  await expect(page.getByText(/True FCF margin 22–75%/)).toHaveCount(0);
  const search = page.getByLabel("Filter companies table");
  await search.fill("unmatchedcompanyxyz");
  await page.getByRole("button", { name: "Clear search", exact: true }).click();
  await expect(search).toHaveValue("");
  await expect(lens).toHaveAttribute("aria-pressed", "true");
  const columns = page.getByRole("button", { name: "Columns", exact: true });
  await columns.click();
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  await expect(columns).toHaveAttribute("aria-expanded", "false");
});

test("a full comparison shows only the selected tickers", async ({ page }) => {
  await page.goto("/compare");
  await expect(page.getByLabel("Comparison presets")).toHaveCount(0);
  await expect(page.getByText(/Remove one to add another/)).toHaveCount(0);
  await page.getByRole("button", { name: "Remove META" }).click();
  await expect(page.getByLabel("Add company to comparison")).toBeVisible();
});

test("an empty portfolio accepts keyboard selection and protects against duplicate additions", async ({ page }) => {
  await page.goto("/portfolio?h=MSFT:100");
  await page.getByRole("button", { name: "Remove MSFT" }).click();
  const input = page.getByLabel("Add ticker to portfolio");
  await expect(input).toBeFocused();
  await expect(page.getByRole("heading", { name: "Build your portfolio" })).toBeVisible();
  await input.fill("al");
  const second = page.getByRole("list", { name: "Matching companies" }).getByRole("button").nth(1);
  const ticker = await second.locator("span").first().innerText();
  await input.press("ArrowDown");
  await input.press("Enter");
  await expect(page.getByLabel(ticker + " relative weight")).toBeVisible();
  await input.fill(ticker);
  await expect(page.getByText(/already in this portfolio/)).toBeVisible();
  await input.press("Escape");
  await expect(input).toHaveValue("");
  await page.getByRole("button", { name: "Import", exact: true }).click();
  const paste = page.getByLabel("Quick paste portfolio tickers");
  await paste.fill("AAPL");
  await paste.press("Enter");
  await paste.pressSequentially("MSFT");
  await expect(paste).toHaveValue("AAPL\nMSFT");
  await expect(page.getByText(/will replace this portfolio/)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Choose CSV" })).toBeVisible();
});
