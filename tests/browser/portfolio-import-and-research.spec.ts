import { expect, test } from "@playwright/test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TrueFcfWaterfall } from "../../src/components/TrueFcfWaterfall";
import { BuybackRealityCard } from "../../src/components/BuybackRealityCard";
import { computeAnnualMetrics } from "../../src/lib/finance";

const upload = (text: string, name = "positions.csv") => ({
  name, mimeType: "text/csv", buffer: Buffer.from(text),
});

test("weight-only replacements discard the previous portfolio's dollar balance", async ({ page }) => {
  await page.goto("/portfolio?h=NVDA:10");
  const csv = page.getByLabel("Import brokerage CSV");
  for (const source of ["file", "paste"]) {
    await csv.setInputFiles(upload("Ticker,Value\nNVDA,50000"));
    await expect(page.getByLabel("NVDA dollar allocation")).toHaveValue("50000");
    if (source === "file") {
      await csv.setInputFiles(upload("Ticker,Weight\nNVDA,40"));
    } else {
      await page.getByRole("button", { name: "Import", exact: true }).click();
      await page.getByLabel("Quick paste portfolio tickers").fill("NVDA 40%");
      await page.getByRole("button", { name: "Apply Portfolio" }).click();
    }
    await expect(page.getByLabel("NVDA relative weight")).toHaveValue("40");
    await page.getByRole("button", { name: "Dollar Value" }).click();
    await expect(page.getByLabel("NVDA dollar allocation")).toHaveValue("100");
    await expect(page.getByText(/Dollar allocations are scaled to/)).toBeVisible();
  }
});

test("a deferred file import cannot overwrite a newer file or a manual edit", async ({ page }) => {
  await page.goto("/portfolio?h=COST:100");
  await expect(page.getByLabel("COST relative weight")).toHaveValue("100");
  await page.evaluate(() => {
    const read = File.prototype.text;
    File.prototype.text = async function () {
      if (this.name === "slow.csv") {
        await new Promise<void>(resolve => {
          window.addEventListener("release-file", () => resolve(), { once: true });
        });
      }
      return read.call(this);
    };
  });
  const csv = page.getByLabel("Import brokerage CSV");
  await csv.setInputFiles(upload("Ticker,Weight\nMSFT,95", "slow.csv"));
  await csv.setInputFiles(upload("Ticker,Weight\nNVDA,80"));
  await expect(page.getByLabel("NVDA relative weight")).toHaveValue("80");
  await page.evaluate(() => window.dispatchEvent(new Event("release-file")));
  await csv.setInputFiles(upload("Ticker,Weight\nMSFT,95", "slow.csv"));
  await page.getByLabel("NVDA relative weight").fill("55");
  await page.evaluate(() => window.dispatchEvent(new Event("release-file")));
  await expect(page.getByText(/portfolio changed while the file was loading/i)).toBeVisible();
  await expect(page.getByLabel("NVDA relative weight")).toHaveValue("55");
  await expect(page.getByLabel("MSFT relative weight")).toHaveCount(0);
});

test("returning to All clears a previous filing topic", async ({ page }) => {
  await page.goto("/feed");
  const filters = page.getByRole("navigation", { name: "Feed sections" });
  await filters.getByRole("button", { name: /Filings & 8-Ks/ }).click();
  const section = page.getByRole("heading", { name: "SEC Filing Changes & 8-Ks" }).locator("xpath=ancestor::section[1]");
  const headlines = await section.locator("article h3").allTextContents();
  expect(headlines.length).toBeGreaterThan(0);
  await section.getByRole("button", { name: /Leadership & Comp/ }).click();
  await expect(page.getByRole("heading", { name: "SEC Filings / Leadership & Comp" })).toBeVisible();
  await filters.getByRole("button", { name: "All", exact: true }).click();
  await expect(filters.getByRole("button", { name: "All", exact: true })).toHaveAttribute("aria-pressed", "true");
  await filters.getByRole("button", { name: /Filings & 8-Ks/ }).click();
  await expect(section.locator("article h3")).toHaveText(headlines);
});

test("fiscal-year aliases share the same x-coordinate in comparison charts", async ({ page }) => {
  const series = ["NVDA", "COST"].map((ticker, i) => ({
    ticker, name: ticker, points: (i ? ["FY2023", "FY2024"] : ["FY23", "FY2023", "FY24"]).map((fiscalYear, j) => ({
      fiscalYear, revenue: 50, trueFcfMargin: 5 + j, sbcPctRevenue: 2, dilutedShares: 10,
    })),
  }));
  await page.route("**/api/compare-history?*", route => route.fulfill({ json: { series } }));
  await page.goto("/compare?t=NVDA,COST");
  const chart = page.getByRole("img", { name: /5-year.*comparison chart/ });
  await expect(chart.locator("circle")).toHaveCount(4);
  const xs = await chart.locator("circle").evaluateAll(nodes => nodes.map(node => Number(node.getAttribute("cx"))));
  expect(xs[0]).toBe(xs[2]);
  expect(xs[1]).toBe(xs[3]);
  expect(xs[0]).toBeLessThan(xs[1]);
});

test("IME confirmation leaves the active company search open until the next Enter", async ({ page }) => {
  await page.goto("/feed");
  await page.getByRole("button", { name: "Search tickers" }).click();
  const search = page.getByRole("combobox", { name: "Search companies" });
  await search.fill("NVDA");
  await expect(page.getByRole("option", { name: /NVDA/ }).first()).toBeVisible();
  await search.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  await expect(search).toBeVisible();
  await search.press("Enter");
  await expect(page).toHaveURL(/\/t\/NVDA/);
});

const series = computeAnnualMetrics([{
  fiscalYear: "FY25", operatingCashFlow: 20, capex: 0, sbc: 1, dividendsPaid: 5,
  revenue: 50, buybacks: 2, dilutedShares: 10,
}]);

test("a zero cash flow bridge item has zero bar width", async ({ page }) => {
  await page.setContent(renderToStaticMarkup(createElement(TrueFcfWaterfall, { period: series[0] })));
  const capex = page.getByText("CapEx", { exact: true }).locator("../../..");
  await expect(capex.locator("[style*='width']")).toHaveAttribute("style", /width:0%;/);
});

test("capital return yields require a market capitalization", async ({ page }) => {
  for (const cap of [0, 100]) {
    await page.setContent(renderToStaticMarkup(createElement(BuybackRealityCard, { series, marketCap: cap })));
    await expect(page.getByText("Total Shareholder Yield").locator("..")).toContainText(cap ? "+6.00%" : "N/A");
    await expect(page.getByText("Dividends (FY25)").locator("..")).toContainText(cap ? "5.00% yield" : "N/A yield");
  }
});

test("importing brokerage history values the current share count at the file price", async ({ page }) => {
  await page.goto("/portfolio");
  await page.getByLabel("Import brokerage CSV").setInputFiles(upload(
    "Ticker,Previous Shares,Current Shares,Price\nNVDA,100,2,10"));
  await expect(page.getByLabel("NVDA dollar allocation")).toHaveValue("20");
});

test("capital deployment bars match small but nonzero reported amounts", async ({ page }) => {
  const series = computeAnnualMetrics([{ fiscalYear: "FY25", revenue: 10, operatingCashFlow: 2,
    capex: 0.000001, buybacks: 0.099, sbc: 0.001, dilutedShares: 1 }]);
  await page.setContent(renderToStaticMarkup(createElement(BuybackRealityCard, { series, marketCap: 5 })));
  const widths = await page.locator('div[style*="width"]').evaluateAll(nodes =>
    nodes.map(node => parseFloat((node as HTMLElement).style.width)));
  expect(widths[0]).toBeCloseTo(99);
  expect(widths[1]).toBeCloseTo(1);
  const capex = page.locator('div[title^="CapEx:" i]');
  expect(await capex.evaluate(node => parseFloat((node as HTMLElement).style.width))).toBeLessThan(0.01);
});
