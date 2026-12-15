import { expect, test } from "@playwright/test";

for (const ticker of ["NVDA", "AAPL", "ZION"]) {
  test(`${ticker} uses the published valuation and resets its scenario`, async ({ page, request }) => {
    const response = await request.get(`/api/v1/t/${ticker}`);
    expect(response.ok()).toBeTruthy();
    const { officialValuation } = await response.json();
    expect(officialValuation.status).toBe("valued");

    await page.goto(`/t/${ticker}/valuation`);
    const assumption = officialValuation.bank ? "Return on tangible equity (%)"
      : officialValuation.operating?.annualizedOperatingEarningsPerShare
        ? "Annual operating earnings per share growth (%)" : "Annual revenue growth (%)";
    const input = page.getByLabel(assumption);
    const section = input.locator("xpath=ancestor::section[1]");
    await expect(section).toContainText(`$${officialValuation.fairValue.toFixed(2)} per share`);
    await input.fill("5");
    await expect(section.getByRole("heading")).toContainText("Your");
    await section.getByRole("button", { name: "Reset assumptions" }).click();
    await expect(section).toContainText(`$${officialValuation.fairValue.toFixed(2)} per share`);
  });
}

test("a bank without a qualified source reports an unavailable estimate", async ({ page, request }) => {
  const response = await request.get("/api/v1/t/JPM");
  const { officialValuation } = await response.json();
  expect(officialValuation.status).toBe("unavailable");
  await page.goto("/t/JPM/valuation");
  await expect(page.getByText(officialValuation.reason)).toBeVisible();
});

test("portfolio shows the same published value and covered weight", async ({ page, request }) => {
  const response = await request.get("/api/v1/t/NVDA");
  const { officialValuation } = await response.json();
  await page.goto("/portfolio?tickers=NVDA");
  const row = page.getByRole("row").filter({ has: page.getByRole("link", { name: /NVDA/ }) });
  const upside = row.locator('td[data-label="Upside"]');
  await expect(upside).toHaveAttribute("title", `$${officialValuation.fairValue.toFixed(2)} fair value, valued ${officialValuation.valuationDate}`);
  await expect(page.getByText(/Fair value estimates cover \d+% of portfolio weight/)).toBeVisible();
});


test("the portable fallback serves companies recovered from production", async ({ request }) => {
  const response = await request.get("/api/v1/t/ASML");
  expect(response.ok()).toBeTruthy();
  const result = await response.json();
  expect(result.ticker).toBe("ASML");
  expect(result.cik).toBe("0000937966");
  expect(result.officialValuation.status).toBe("valued");
  expect(result.officialValuation.currency).toBe("USD");
  expect(result.officialValuation.fairValue).toBeGreaterThan(0);
  const index = await (await request.get("/api/search-index")).json();
  expect(index.find((company: { ticker: string }) => company.ticker === "ASML").officialValuation)
    .toEqual(result.officialValuation);
});


test("the screener displays a bank's official valuation", async ({ page, request }) => {
  const response = await request.get("/api/v1/t/ZION");
  const { officialValuation } = await response.json();
  expect(officialValuation.status).toBe("valued");
  await page.goto("/");
  await page.getByRole("searchbox", { name: "Filter companies table" }).fill("ZION");
  const row = page.getByRole("row").filter({ has: page.getByRole("link", { name: /ZION/ }) });
  const value = row.locator('[data-label="Upside"]');
  const title = await value.getAttribute("title");
  expect(title).toContain(`$${officialValuation.fairValue.toFixed(2)} per share`);
  expect(title).toContain(officialValuation.valuationDate);
});
