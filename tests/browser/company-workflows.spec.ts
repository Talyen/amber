import { expect, test } from "@playwright/test";

test("adding an exact ticker works in comparison and portfolio pickers", async ({ page }) => {
  await page.goto("/compare?t=MSFT");
  const compare = page.getByRole("textbox", { name: "Add company to comparison" });
  await compare.fill("V");
  await compare.press("Enter");
  await expect(page.getByRole("button", { name: "Remove V", exact: true })).toBeVisible();

  await page.goto("/portfolio?h=MSFT:100");
  await expect(page.getByRole("slider", { name: "MSFT relative weight" })).toHaveValue("100");
  const portfolio = page.getByRole("textbox", { name: "Add ticker to portfolio" });
  await portfolio.fill("V");
  await expect(page.getByRole("button", { name: /^V Visa/i })).toBeVisible();
  await portfolio.press("Enter");
  await expect(page.getByRole("slider", { name: "V relative weight", exact: true })).toBeVisible();
});

test("the gross margin chart includes fiscal years with reported losses", async ({ page }) => {
  await page.goto("/t/RIVN");
  const chart = page.getByRole("img", { name: /RIVN multi-year Gross Margin/ });
  await expect(chart.locator('circle[fill="var(--amber)"]')).toHaveCount(5);
});

test("bank valuation pages exclude operating-company cash-flow and EV charts", async ({ page }) => {
  await page.goto("/t/JPM/valuation");
  await expect(page.getByRole("heading", { name: /Price vs. Revenue \/ Share/ })).toBeVisible();
  await expect(page.getByRole("heading", { name: /Historical Valuation Bands \(EV|Price vs. True FCF/ })).toHaveCount(0);
});

test("public insider signal links open the company's Insiders tab", async ({ request, page }) => {
  const res = await request.get("/api/v1/signals?type=insiders&limit=1");
  expect(res.ok()).toBe(true);
  const { insider_buys: [buy] } = await res.json();
  const url = new URL(buy.url);
  await page.goto(url.pathname + url.search);
  await expect(page.getByRole("tab", { name: /Insiders/ })).toHaveAttribute("aria-selected", "true");
});

test("shared screens retain sectors with fewer covered companies", async ({ page }) => {
  await page.goto("/?sector=Financials&rotce=14");
  const sector = page.getByRole("combobox", { name: "Sector", exact: true });
  await expect(sector).toHaveValue("Financials");
  await expect(sector.getByRole("option", { name: "Real Estate & REITs" })).toHaveCount(1);
});
