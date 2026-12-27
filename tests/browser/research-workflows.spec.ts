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

test("the annual revenue chart displays Rivian's reported FY25 net loss", async ({ page }) => {
  await page.goto("/embed/RIVN?chart=sankey&period=FY25");
  const chart = page.locator("svg[role=img]").last();
  await expect(chart).toContainText(/[-−]\$3\.6\d?B/);
});

test("an exported revenue chart retains the displayed label color in dark mode", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/embed/AAPL?chart=sankey");
  const chart = page.locator("svg[role=img]").last();
  const fill = await chart.locator("text").first().evaluate(el => getComputedStyle(el).fill);
  const blobText = page.evaluate(() => new Promise<string>(resolve => {
    const original = URL.createObjectURL;
    URL.createObjectURL = function (blob) {
      if (blob instanceof Blob && blob.type.startsWith("image/svg+xml")) {
        URL.createObjectURL = original;
        void blob.text().then(resolve);
      }
      return original.call(URL, blob);
    };
  }));
  await chart.locator("xpath=ancestor::section[1]").getByRole("button", { name: "Download PNG card" }).click();
  const color = await page.evaluate(xml => {
    const svg = new DOMParser().parseFromString(xml, "image/svg+xml");
    const text = svg.querySelector("text");
    return text?.style.fill || text?.getAttribute("fill");
  }, await blobText);
  expect(color).toBe(fill);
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

test("denied clipboard access gives a usable chart embed fallback", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", {
    configurable: true, value: { writeText: async () => { throw new DOMException("Denied", "NotAllowedError"); } },
  }));
  await page.goto("/embed/AAPL?chart=sankey");
  await page.getByRole("button", { name: "Embed or share chart" }).click();
  const dialog = page.getByRole("dialog", { name: "Embed chart options" });
  await dialog.getByRole("button", { name: "Copy HTML" }).click();
  await expect(dialog.getByRole("status")).toContainText(/manually/i);
  expect(await page.evaluate(() => window.getSelection()?.toString())).toContain("<iframe");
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
