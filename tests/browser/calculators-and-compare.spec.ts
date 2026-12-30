import { expect, test } from "@playwright/test";

test("calculator links load the requested company beyond the largest 120 presets", async ({ page, request }) => {
  const response = await request.get("/api/v1/t/RIVN");
  expect(response.ok()).toBe(true);
  const company = await response.json();
  const netDebt = company.total_debt_m - company.cash_and_equiv_m;
  expect(netDebt).toBeLessThan(0);
  const ev = (company.market_cap_m + netDebt) / 1000;
  for (const slug of ["reverse-dcf", "fcf-yield", "sbc-dilution", "rule-of-40"]) {
    await page.goto(`/${slug}-calculator?ticker=rivn`);
    await expect(page.locator('main a[href^="/t/RIVN/"]')).toBeVisible();
    await expect(page.getByRole("button", { name: "RIVN", exact: true })).toBeVisible();
    if (slug === "reverse-dcf") {
      await expect(page.getByLabel("Enterprise Value ($B)")).toHaveValue(String(ev));
    } else if (slug === "fcf-yield") {
      await expect(page.getByLabel(/Net Debt/)).toHaveValue(String(netDebt / 1000));
      await expect(page.getByText("Enterprise Value", { exact: true }).locator("+ dd")).toHaveText(`$${ev.toFixed(3)}B`);
    }
  }
});

test("an unavailable calculator link identifies custom inputs and exact ticker search recovers", async ({ page }) => {
  await page.goto("/fcf-yield-calculator?ticker=JPM");
  await expect(page.getByText("No preset for JPM. Showing custom inputs.")).toBeVisible();
  await expect(page.locator('main a[href^="/t/"]')).toHaveCount(0);
  await page.getByRole("textbox", { name: "Search company preset" }).fill("V");
  await page.getByRole("button", { name: "V", exact: true }).click();
  await expect(page.getByText(/No preset for/)).toHaveCount(0);
  await expect(page.locator('main a[href="/t/V/valuation"]')).toBeVisible();
});

test("reverse DCF uses enterprise value and withholds projections without a solution", async ({ page, request }) => {
  const nvda = await (await request.get("/api/v1/t/NVDA")).json();
  await page.goto("/reverse-dcf-calculator");
  const value = page.getByLabel("Enterprise Value ($B)");
  await expect(value).toHaveValue(String(nvda.enterprise_value_m / 1000));
  const revenue = page.getByLabel("Base Annual Revenue ($B)");
  const estimates = page.locator("main dl dd");
  await expect(estimates).toHaveCount(4);
  await revenue.fill("0");
  await expect(page.getByText(/Enter positive values/)).toBeVisible();
  await expect(estimates).toHaveText(["N/A", "N/A", "N/A", "N/A"]);
  await revenue.fill("0.01");
  await expect(page.getByText(/outside the model/)).toBeVisible();
  await expect(estimates).toHaveText(["N/A", "N/A", "N/A", "N/A"]);
  await page.getByRole("button", { name: "NVDA", exact: true }).click();
  await expect(estimates.first()).toHaveText(/^\$/);
});

test("FCF yield preserves negative enterprise value without inventing a positive denominator", async ({ page }) => {
  await page.goto("/fcf-yield-calculator");
  await page.getByLabel(/Market Cap/).fill("10");
  await page.getByLabel(/Net Debt/).fill("-12");
  await expect(page.getByText("Enterprise Value", { exact: true }).locator("+ dd")).toHaveText("−$2.000B");
  await expect(page.getByText("True FCF / Enterprise Value").locator("+ dd")).toHaveText("N/A");
  await expect(page.getByText("Implied EV / True FCF").locator("+ dd")).toHaveText("N/A");
  await page.getByLabel(/Market Cap/).fill("0");
  await expect(page.getByText(/Enter a positive market cap/)).toBeVisible();
});

test("typing a negative number into a calculator keeps its sign", async ({ page }) => {
  await page.goto("/fcf-yield-calculator");
  await page.getByLabel(/Market Cap/).fill("10");
  const netDebt = page.getByLabel(/Net Debt/);
  await netDebt.fill("");
  await expect(netDebt).toHaveValue("");
  await netDebt.pressSequentially("-2.5");
  await expect(netDebt).toHaveValue("-2.5");
  await expect(page.getByText("Enterprise Value", { exact: true }).locator("+ dd")).toHaveText("$7.500B");
  await netDebt.fill("");
  await netDebt.blur();
  await expect(netDebt).toHaveValue("0");
});

test("SBC dilution keeps undefined margins, multiples and ownership unavailable", async ({ page }) => {
  await page.goto("/sbc-dilution-calculator");
  await page.getByLabel(/Annual Revenue/).fill("0");
  await expect(page.getByText("SBC as % of revenue").locator("+ dd")).toHaveText("N/A");
  await expect(page.getByText("True FCF margin N/A vs. headline N/A")).toBeVisible();
  await page.getByLabel(/Reported Free Cash Flow/).fill("1");
  await page.getByLabel(/Stock-Based Compensation/).fill("1");
  await expect(page.getByText("P / True FCF").locator("+ dd")).toHaveText("N/A");
  await page.getByLabel(/Annual Net Share Change/).fill("-100");
  await expect(page.getByText(/Ownership stake retained/).locator("+ dd")).toHaveText("N/A");
});

test("the Rule of 40 verdict agrees with a score of exactly 40", async ({ page }) => {
  await page.goto("/rule-of-40-calculator");
  await page.getByLabel("Revenue Growth (%)").fill("0.3");
  await page.getByLabel("Headline FCF Margin (%)").fill("39.8");
  await page.getByLabel("SBC % of Revenue").fill("0.1");
  await expect(page.getByText("True Rule of 40 Score").locator("+ div")).toHaveText("40.0%");
  await expect(page.getByText(/Passes the Rule of 40 even/)).toBeVisible();
});

test("an outage preserves the shared comparison until the complete list loads", async ({ page }) => {
  await page.route("**/api/search-index/compare", route => route.fulfill({ status: 503 }), { times: 1 });
  await page.goto("/compare?t=NVDA,JPM");
  await expect(page.getByRole("main").getByRole("alert")).toContainText("Could not load the company list.");
  await expect(page).toHaveURL(/t=NVDA,JPM$/);
  const share = page.getByRole("button", { name: "Share / Export" });
  await expect(share).toBeDisabled();
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.getByRole("button", { name: "Remove JPM" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Remove NVDA" })).toBeVisible();
  await expect(share).toBeEnabled();
});

test("an empty comparison response can be retried and a repeated exact ticker adds no substitute", async ({ page }) => {
  await page.route("**/api/search-index/compare", route => route.fulfill({ json: [] }), { times: 1 });
  await page.goto("/compare?t=V");
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  const add = page.getByLabel("Add company to comparison");
  await add.fill("V");
  await add.press("Enter");
  await expect(add).toHaveValue("V");
  await expect(page).toHaveURL(/t=V$/);
});
