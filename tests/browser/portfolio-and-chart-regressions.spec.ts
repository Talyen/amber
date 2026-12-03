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
  const latest = await page.getByRole("region", { name: /Quarterly Cash Flow/ }).locator("tbody tr").first().getByRole("rowheader").innerText();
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
  await page.getByRole("button", { name: "Quick Paste" }).click();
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
  const sales = page.getByRole("button", { name: /^Insider Sales \(/ });
  await sales.click();
  const count = Number((await sales.innerText()).match(/\((\d+)\)/)?.[1]);
  expect(count).toBeGreaterThan(0);
  const section = page.getByRole("heading", { name: "Insider Activity (Form 4)" }).locator("xpath=ancestor::section[1]");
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
  const panel = page.getByText("Priced-In Growth (10Y Rev CAGR)", { exact: true }).locator("..");
  const row = panel.getByText(ticker, { exact: true }).locator("../..");
  await expect(row).toContainText(/-\d/);
  const geometry = await row.locator("[style*='width']").evaluate(el => {
    const style = (el as HTMLElement).style;
    return { left: parseFloat(style.left), width: parseFloat(style.width) };
  });
  expect(geometry.width).toBeGreaterThan(0);
  expect(geometry.left + geometry.width).toBeCloseTo(50);
});
