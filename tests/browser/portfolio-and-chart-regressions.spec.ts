import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";

declare global {
  interface Window {
    recordCanvasText: (text: string) => Promise<void>;
  }
}

async function captureCardText(page: Page) {
  const labels: string[] = [];
  await page.exposeFunction("recordCanvasText", (label: string) => { labels.push(label); });
  await page.evaluate(() => {
    const original = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (...args) {
      void window.recordCanvasText(args[0]);
      return original.apply(this, args);
    };
  });
  return labels;
}

test("a comparison PNG cites a link to the companies on the card", async ({ page }) => {
  await page.goto("/compare?t=COST,NVDA,MSFT");
  await expect(page.getByRole("button", { name: "Remove COST" })).toBeVisible();
  const labels = await captureCardText(page);
  await page.getByRole("button", { name: "Share / Export" }).click();
  const download = page.waitForEvent("download");
  await page.getByRole("menuitem", { name: "Export PNG card" }).click();
  await download;
  await expect.poll(() => labels.join(" ")).toContain("/compare/COST-vs-NVDA-vs-MSFT");
});

test("a quarterly workspace link initially inspects its latest filed quarter", async ({ page }) => {
  await page.goto("/t/COST/sbc?cadence=quarterly");
  await expect(page.locator("#ledger-caption")).toContainText("Quarterly");
  const latest = await page.getByRole("region", { name: /Quarterly ledger/ }).locator("tbody tr").first().getByRole("rowheader").innerText();
  const readout = page.getByText("Period", { exact: true }).locator("..");
  await expect(readout).toContainText(latest);
});

test("the quarterly chart selector reports the number of filed periods", async ({ page }) => {
  await page.goto("/embed/JHX?chart=true-fcf&cadence=quarterly");
  const count = await page.locator("svg g[aria-label*='Reported FCF']").count();
  expect(count).toBeGreaterThanOrEqual(4);
  await expect(page.getByRole("button", { name: /^Quarterly/ })).toHaveText(`Quarterly (${count}Q)`);
});

test("an embedded reverse model opens its current assumptions in the workspace", async ({ page }) => {
  await page.goto("/embed/NVDA?chart=reverse-dcf&wacc=11&mult=24&margin=34&sbc=2");
  const slider = page.getByRole("slider").first();
  await expect(slider).toHaveValue("11");
  await slider.focus();
  await slider.press("ArrowRight");
  const current = await slider.inputValue();
  const model = page.getByRole("link", { name: /Interactive model/ });
  await expect(model).toHaveAttribute("href", /model=reverse/);
  const target = new URL((await model.getAttribute("href"))!);
  await page.goto(target.pathname + target.search);
  await expect(page.getByRole("slider").first()).toHaveValue(current);
  await expect(page.getByRole("slider").nth(1)).toHaveValue("24");
});

test("switching portfolio input units preserves holdings' relative allocations", async ({ page }) => {
  await page.goto("/portfolio?h=COST:75,NVDA:25");
  await expect(page.getByLabel("COST relative weight")).toHaveValue("75");
  await page.getByRole("button", { name: "Dollar Value" }).click();
  const a = Number(await page.getByLabel("COST dollar allocation").inputValue());
  const b = Number(await page.getByLabel("NVDA dollar allocation").inputValue());
  expect(a / b).toBeCloseTo(3);
  await page.getByLabel("COST dollar allocation").fill(String(b));
  await page.getByRole("button", { name: "Weights", exact: true }).click();
  const cost = Number(await page.getByLabel("COST relative weight").inputValue());
  expect(cost).toBe(Number(await page.getByLabel("NVDA relative weight").inputValue()));
});

test("Quick Paste flags an invalid holding before replacing the portfolio", async ({ page }) => {
  await page.goto("/portfolio?h=COST:100");
  await page.getByRole("button", { name: "Import", exact: true }).click();
  const input = page.getByRole("textbox", { name: "Quick paste portfolio tickers" });
  await input.fill("NVDA 60%, MSDT 40%");
  await page.getByRole("button", { name: "Apply Portfolio" }).click();
  await expect(input).toHaveValue("NVDA 60%, MSDT 40%");
  await expect(page.getByText(/could not import.*MSDT/i)).toBeVisible();
  await expect(page.getByLabel("COST relative weight")).toHaveValue("100");
});

test("a shared grouped screen reopens with sector rows", async ({ page }) => {
  await page.goto("/?sbc=100");
  const group = page.getByRole("button", { name: "Group by Sector" });
  await group.click();
  const groups = page.locator("tbody tr td[colspan]").filter({ hasText: /\(\d+\)/ });
  await expect(groups.first()).toBeVisible();
  await page.reload();
  await expect(groups.first()).toBeVisible();
});

test("the dedicated insider sales feed displays all counted transactions", async ({ page }) => {
  await page.goto("/feed");
  const sales = page.getByRole("button", { name: /^Insider sales \(/ });
  await sales.click();
  const count = Number((await sales.innerText()).match(/\((\d+)\)/)?.[1]);
  expect(count).toBeGreaterThan(0);
  const section = page.getByRole("heading", { name: "Insider activity (Form 4)" }).locator("xpath=ancestor::section[1]");
  await expect(section.getByRole("link")).toHaveCount(count);
});

test("a funded sub-percent holding retains its weight in the portfolio and PNG", async ({ page }) => {
  await page.goto("/portfolio?h=COST:99.6,NVDA:0.4");
  const input = page.getByLabel("NVDA relative weight");
  await expect(input.locator("xpath=ancestor::td[1]")).toContainText("0.4%");
  const labels = await captureCardText(page);
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "PNG", exact: true }).click();
  await download;
  await expect.poll(() => labels).toContain("0.4% weight");
});

test("negative priced-in growth extends to the left of zero in Compare", async ({ page, request }) => {
  const result = await (await request.get("/api/v1/screener?maxImpliedCagr=-1&limit=1")).json();
  const ticker = result.companies[0]?.ticker ?? "SHEL";
  await page.goto(`/compare?t=${ticker},NVDA`);
  const measure = page.getByLabel("Revenue growth measure");
  await expect(measure.getByRole("button", { name: "Reported" })).toHaveAttribute("aria-pressed", "true");
  await measure.getByRole("button", { name: "Priced-in" }).click();
  const panel = measure.locator("../..");
  const row = panel.getByText(ticker, { exact: true }).locator("../..");
  await expect(row).toContainText(/−\d/);
  const geometry = await row.locator("[style*='width']").evaluate(el => {
    const style = (el as HTMLElement).style;
    return { left: parseFloat(style.left), width: parseFloat(style.width) };
  });
  const zero = await row.locator("[style*='left']:not([style*='width'])").evaluate(el => parseFloat((el as HTMLElement).style.left));
  expect(geometry.width).toBeGreaterThan(0);
  expect(geometry.left + geometry.width).toBeCloseTo(zero);
});

test("shared links with unavailable holdings never substitute starter stocks", async ({ page }) => {
  await page.goto("/portfolio?h=RETIRED:100");
  await expect(page.getByText("Unavailable shared holdings: RETIRED.")).toBeVisible();
  await expect(page.getByRole("spinbutton", { name: /relative weight/ })).toHaveCount(0);
  await page.goto("/portfolio?h=RETIRED:40,NVDA:60");
  await expect(page.getByText("Unavailable shared holdings: RETIRED.")).toBeVisible();
  await expect(page.getByLabel("NVDA relative weight")).toHaveValue("60");
});

test("Holdings Radar retries an outage and opens the selected filing", async ({ page, request }) => {
  const signals = await (await request.get("/api/portfolio/signals?tickers=AAPL")).json();
  const diff = signals.diffs[0];
  let available = false;
  await page.route("**/api/portfolio/signals?*", route => available
    ? route.fulfill({ json: signals })
    : route.fulfill({ status: 503, json: {} }));
  await page.goto("/portfolio?h=AAPL:100");
  const retry = page.getByRole("button", { name: "Retry holdings radar" });
  await expect(retry).toBeVisible();
  available = true;
  await retry.click();
  const filing = page.getByRole("link").filter({ hasText: diff.headline.replace(/\s*\(\d{4}-\d{2}-\d{2}\)$/, "") }).first();
  await expect(filing).toHaveAttribute("href", `/filings/${encodeURIComponent(diff.id)}`);
  await filing.click();
  await expect(page.getByRole("heading", { name: diff.headline, exact: true })).toBeVisible();
});

test("the sensitivity matrix includes the active model near both slider limits", async ({ page }) => {
  for (const [wacc, multiple] of [["6.75", 13], ["14.75", 39]] as const) {
    await page.goto(`/embed/NVDA?chart=reverse-dcf&wacc=${wacc}&mult=${multiple}`);
    const cell = page.getByRole("button", { pressed: true, name: /^Set WACC/ });
    await expect(cell).toHaveAccessibleName(new RegExp(`Set WACC to ${wacc}% and exit multiple to ${multiple}x`));
    await expect(page.getByRole("button", { name: /^Set WACC/ })).toHaveCount(25);
    await page.getByRole("button", { name: /^Set WACC/ }).nth(12).click();
    await expect(cell).toHaveCount(1);
  }
});

test("a failed chart export shows feedback and can be retried", async ({ page }) => {
  await page.goto("/embed/NVDA?chart=true-fcf");
  const download = page.getByRole("button", { name: "Download PNG card" });
  await expect(download).toBeVisible();
  await page.evaluate(() => {
    const original = HTMLCanvasElement.prototype.toDataURL;
    HTMLCanvasElement.prototype.toDataURL = function () {
      HTMLCanvasElement.prototype.toDataURL = original;
      throw new Error("Canvas export unavailable");
    };
  });
  await download.click();
  await expect(page.getByRole("alert").filter({ hasText: "Could not export the PNG" })).toBeVisible();
  const saved = page.waitForEvent("download");
  await download.click();
  expect((await saved).suggestedFilename()).toMatch(/NVDA.*\.png/i);
  await expect(page.getByText("Could not export the PNG. Try again.")).toHaveCount(0);
});

test("comparison history can recover without losing the selected companies or metric", async ({ page }) => {
  let available = false;
  await page.route("**/api/compare-history?*", route => available
    ? route.continue()
    : route.fulfill({ status: 503, json: {} }));
  await page.goto("/compare?t=COST,NVDA");
  const retry = page.getByRole("button", { name: "Retry historical filings" });
  await expect(retry).toBeVisible();
  await page.getByRole("button", { name: "Share count (indexed)" }).click();
  available = true;
  await retry.click();
  await expect(page.getByRole("img", { name: "5-year Share count (indexed) comparison chart" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Remove COST" })).toBeVisible();
});

test("quarter-point discount rates agree on the slider and the exported reverse DCF card", async ({ page }) => {
  await page.goto("/embed/NVDA?chart=reverse-dcf&wacc=6.75");
  await expect(page.getByLabel("Discount Rate (WACC)", { exact: true })).toHaveValue("6.75");
  await expect(page.locator('label[for="dcf-wacc"]').locator("..")).toContainText("6.75%");
  const labels = await captureCardText(page);
  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download PNG card" }).click();
  await downloading;
  await expect.poll(() => labels).toContain("6.75%");
});

test("a thesis PNG reports export failure and labels the starting growth assumption on retry", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", { value: undefined }));
  await page.goto("/t/NVDA?tab=dcf&model=scenario&rev=22.4");
  await expect(page.locator("#sc-growth")).toHaveValue("22.4");
  const labels = await captureCardText(page);
  await page.evaluate(() => {
    const original = HTMLCanvasElement.prototype.toDataURL;
    HTMLCanvasElement.prototype.toDataURL = function () {
      HTMLCanvasElement.prototype.toDataURL = original;
      throw new Error("Export failed");
    };
  });
  const copy = page.getByRole("button", { name: "Copy Card", exact: true });
  await copy.click();
  await expect(page.getByRole("alert").filter({ hasText: "Could not export the thesis PNG" })).toBeVisible();
  await expect(page.getByText("Saved PNG", { exact: true })).toHaveCount(0);
  const saved = page.waitForEvent("download");
  await copy.click();
  expect((await saved).suggestedFilename()).toContain("thesis.png");
  await expect.poll(() => labels).toContain("YEAR-1 REVENUE GROWTH");
  expect(labels).toContain("+22.4%");
});

test("a lens CSV leaves inapplicable financial-sector cash flow blank", async ({ page }) => {
  await page.goto("/lenses/hidden-dilution");
  const downloaded = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download CSV", exact: true }).click();
  const csv = await readFile((await (await downloaded).path())!, "utf8");
  const sofi = csv.split("\n").find(line => line.startsWith("SOFI,"));
  expect(sofi).toBeDefined();
  // The last five columns are True FCF, its margin, SBC, dilution, and implied growth.
  expect(sofi!.split(",").slice(-5, -3)).toEqual(["", ""]);
});
