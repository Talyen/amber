import { expect, test } from "@playwright/test";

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
