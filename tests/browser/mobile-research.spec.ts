import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

test("Explore shows the sorted metric alongside estimated upside on a phone", async ({ page }) => {
  await page.goto("/");
  const first = page.locator(".amber-table--list tbody tr").first();
  await expect(first).toBeInViewport();
  await page.getByLabel("Sort companies").selectOption("impliedCagr:desc");
  await expect(first.locator('[data-label="Priced-In Growth"]')).toBeVisible();
  await expect(first.locator('[data-label="Mkt Cap"]')).toBeHidden();
  await expect(first.locator('[data-label="Upside"]')).toBeVisible();
});

test("the fair value shortcut brings the model into view", async ({ page }) => {
  await page.goto("/t/NVDA");
  await expect(page.getByRole("tab", { name: "Valuation" })).toBeEnabled();
  await page.getByRole("button", { name: /See valuation assumptions/ }).tap();
  await expect(page.getByRole("tab", { name: "Valuation" })).toBeFocused();
  await expect(page.getByRole("heading", { name: "Adjust the assumptions" })).toBeInViewport();
});

test("Compare switches between charts without scrolling past all three", async ({ page }) => {
  await page.goto("/compare");
  const picker = page.getByRole("group", { name: "Comparison chart" });
  await picker.getByRole("button", { name: "Stock comp" }).tap();
  await expect(page.getByText("Stock compensation / revenue", { exact: true })).toBeVisible();
  await expect(page.getByText("True FCF margin (FCF − SBC)", { exact: true })).toBeHidden();
  await picker.getByRole("button", { name: "Growth" }).tap();
  const growth = page.getByLabel("Revenue growth measure");
  await expect(growth.getByRole("button", { name: "Reported" })).toHaveAttribute("aria-pressed", "true");
  await growth.getByRole("button", { name: "Priced-in" }).tap();
  await expect(page.getByRole("rowheader", {name: "Priced-in growth (10Y)"})).toBeVisible();
});

test("the sample portfolio takes the user to the paste field", async ({ page }) => {
  await page.goto("/portfolio");
  await page.getByRole("button", { name: "Import", exact: true }).tap();
  const field = page.getByLabel("Quick paste portfolio tickers");
  await expect(field).toBeFocused();
  await expect(field).toBeInViewport();
});

test("one fiscal year selection updates the entire financial picture", async ({ page }) => {
  await page.goto("/t/NVDA");
  await expect(page.getByRole("tab", { name: "Valuation" })).toBeEnabled();
  const section = page.getByRole("region", { name: "Financial trajectory" });
  await expect(section.locator("svg")).toHaveCount(4);
  const years = section.getByRole("button");
  await expect(years.last()).toHaveAttribute("aria-pressed", "true");
  await years.first().tap();
  await expect(section.getByText("No prior year")).toHaveCount(4);
  await expect(years.first()).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("region", { name: "Valuation rationale" })).toContainText("Fair value sensitivity");
});

test("Explore remembers optional columns and restores the defaults", async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 920 });
  await page.goto("/");
  const columns = page.getByRole("button", { name: "Columns", exact: true });
  const implied = page.getByRole("checkbox", { name: "Priced-In Growth" });
  await columns.click();
  await expect(implied).not.toBeChecked();
  await implied.check();
  await page.reload();
  await columns.click();
  await expect(implied).toBeChecked();
  await page.getByRole("button", { name: "Reset columns" }).click();
  await expect(implied).not.toBeChecked();
});
