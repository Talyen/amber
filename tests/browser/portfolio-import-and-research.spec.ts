import { expect, test } from "@playwright/test";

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

test("importing brokerage history values the current share count at the file price", async ({ page }) => {
  await page.goto("/portfolio");
  await page.getByLabel("Import brokerage CSV").setInputFiles(upload(
    "Ticker,Previous Shares,Current Shares,Price\nNVDA,100,2,10"));
  await expect(page.getByLabel("NVDA dollar allocation")).toHaveValue("20");
});
