import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";

test("returning to Overview on a company subpage survives reloading", async ({ page }) => {
  await page.goto("/t/AAPL/sbc");
  await expect(page.locator("#tab-fcf")).toHaveAttribute("aria-selected", "true");
  await page.locator("#tab-overview").click();
  await page.reload();
  await expect(page.locator("#tab-overview")).toHaveAttribute("aria-selected", "true");
});

test("the cash flow bridge follows the quarterly ledger period", async ({ page }) => {
  await page.goto("/t/COST/sbc?cadence=quarterly");
  await expect(page.locator("#ledger-caption")).toContainText("Quarterly");
  const row = page.getByRole("region", { name: /Quarterly Cash Flow/ }).locator("tbody tr").first();
  const quarter = await row.getByRole("rowheader").innerText();
  await expect(page.getByRole("heading", { name: /^True FCF Bridge/ })).toHaveText(`True FCF Bridge (${quarter})`);
});

test("a public screener result links to its filters in Explore", async ({ request }) => {
  const response = await request.get("/api/v1/screener?sector=semiconductors&maxSbcPct=10&minMarketCapB=1");
  expect(response.ok()).toBe(true);
  const result = await response.json();
  expect(result.returned).toBeGreaterThan(0);
  const filters = new URL(result.explore_url).searchParams;
  expect(filters.get("sector")).toBe(result.companies[0].sector);
  expect(filters.get("sbc")).toBe("10");
  expect(filters.get("cap")).toBe("1");
});

async function openFilingFeed(page: Page) {
  await page.goto("/feed");
  const filings = page.getByRole("button", { name: /^Filings & 8-Ks/ });
  await filings.click();
  return filings;
}

test("a filing headline opens that filing's detail page", async ({ page }) => {
  await openFilingFeed(page);
  const title = page.locator("article h3").first();
  const headline = await title.innerText();
  await title.click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(headline);
});

test("the expanded filings feed includes all the counted stories", async ({ page }) => {
  const filings = await openFilingFeed(page);
  const count = Number((await filings.innerText()).match(/\((\d+)\)/)?.[1]);
  expect(count).toBeGreaterThan(30);
  await page.getByRole("button", { name: /^Show more SEC changes/ }).click();
  await expect(page.locator("article h3")).toHaveCount(count);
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

test("the quarterly ledger CSV includes the revenue growth shown in its rows", async ({ page }) => {
  await page.goto("/t/COST/sbc?cadence=quarterly");
  await expect(page.locator("#ledger-caption")).toContainText("Quarterly");
  const row = page.getByRole("region", { name: /Quarterly Cash Flow/ }).locator("tbody tr").first();
  const visible = await row.locator('[data-label="Revenue"] span').nth(1).innerText();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export CSV", exact: true }).click();
  const csv = await readFile((await (await download).path())!, "utf8");
  const [header, first] = csv.split("\n").map(line => line.split(","));
  const column = header.indexOf("YoY Revenue Growth (%)");
  expect(column).toBeGreaterThanOrEqual(0);
  expect(Number(first[column])).toBeCloseTo(parseFloat(visible), 0);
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
