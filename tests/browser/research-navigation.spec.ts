import { readFile } from "node:fs/promises";
import { reconcileFilingInputs } from "../../src/data/filing-supplements";
import { sanitizeGeneratedCompany } from "../../src/data/generated-company-sanitize";
import type { CompanySnapshot } from "../../src/lib/finance";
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

test("Alibaba's financial ledger identifies its foreign annual filing", async ({ page }) => {
  await page.goto("/t/BABA/sbc");
  await expect(page.locator("#ledger-caption")).toHaveAttribute("title", /20-F/);
  await expect(page.locator("#ledger-caption")).not.toHaveAttribute("title", /10-K/);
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

test("historical ROIC omits fiscal periods without reported debt or cash", async ({ page }) => {
  const companies: CompanySnapshot[] = JSON.parse(await readFile("src/data/generated/companies.json", "utf8"));
  const missingInputs = (row: CompanySnapshot["annuals"][number]) =>
    row.fiscalYear !== "TTM" && row.operatingIncome != null && row.stockholdersEquity != null &&
    (row.totalDebt == null || row.cashAndEquiv == null);
  const tradeDesk = companies.find(company => company.ticker === "TTD")!;
  const company = reconcileFilingInputs(sanitizeGeneratedCompany(tradeDesk));
  await page.goto(`/t/${company.ticker}`);
  const chart = page.getByRole("img", { name: `${company.ticker} multi-year gross margin, operating margin, and ROIC trend` });
  await expect(chart).toBeVisible();
  const missingYears = new Set(company.annuals.filter(missingInputs).map(row => row.fiscalYear));
  const years = chart.locator("text").filter({ hasText: /^FY\d+$/ });
  const labels = await years.evaluateAll(els => els.map(el => ({ year: el.textContent, x: el.getAttribute("x") })));
  const excluded = labels.filter(label => missingYears.has(label.year!));
  expect(excluded.length).toBeGreaterThan(0);
  for (const { x } of excluded) await expect(chart.locator(`circle[cx="${x}"][fill="var(--positive)"]`)).toHaveCount(0);
});

test("comparison exports offer manual copying when the browser denies clipboard access", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
    writeText: async () => { throw new DOMException("Clipboard unavailable", "NotAllowedError"); },
  }}));
  await page.goto("/compare?t=NVDA,MSFT");
  await page.getByRole("button", { name: /Share \/ Export/ }).click();
  await page.getByRole("menuitem", { name: "Copy Markdown table" }).click();
  await expect(page.getByRole("textbox", { name: "Copy manually" })).toHaveValue(/NVDA vs\. MSFT/);
});

test("selecting a historical cash-flow period updates its detailed bridge", async ({ page }) => {
  await page.goto("/t/COST/sbc");
  const period = page.locator('g[aria-label*=": Reported FCF"]').first();
  await period.focus();
  const label = (await period.getAttribute("aria-label"))!.split(":")[0];
  await expect(page.getByRole("heading", { name: /True FCF bridge/ })).toHaveText(`True FCF bridge (${label})`);
});
