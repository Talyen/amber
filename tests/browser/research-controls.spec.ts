import { expect, test } from "@playwright/test";

test("clearing an unmatched query preserves the lens and keeps panels exclusive", async ({ page }) => {
  await page.goto("/");
  const lens = page.getByRole("button", { name: /Cash Machines/ }).first();
  await lens.click();
  await expect(page.getByText(/True FCF margin 22–75%/)).toHaveCount(0);
  const search = page.getByLabel("Filter companies table");
  await search.fill("unmatchedcompanyxyz");
  await page.getByRole("button", { name: "Clear search", exact: true }).click();
  await expect(search).toHaveValue("");
  await expect(lens).toHaveAttribute("aria-pressed", "true");
  const columns = page.getByRole("button", { name: "Columns", exact: true });
  await columns.click();
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  await expect(columns).toHaveAttribute("aria-expanded", "false");
});

test("a full comparison shows only the selected tickers", async ({ page }) => {
  await page.goto("/compare");
  await expect(page.getByLabel("Comparison presets")).toHaveCount(0);
  await expect(page.getByText(/Remove one to add another/)).toHaveCount(0);
  await page.getByRole("button", { name: "Remove META" }).click();
  await expect(page.getByLabel("Add company to comparison")).toBeVisible();
});

test("an empty portfolio accepts keyboard selection and protects against duplicate additions", async ({ page }) => {
  await page.goto("/portfolio?h=MSFT:100");
  await page.getByRole("button", { name: "Remove MSFT" }).click();
  const input = page.getByLabel("Add ticker to portfolio");
  await expect(input).toBeFocused();
  await expect(page.getByRole("heading", { name: "Build your portfolio" })).toBeVisible();
  await input.fill("al");
  const second = page.getByRole("list", { name: "Matching companies" }).getByRole("button").nth(1);
  const ticker = await second.locator("span").first().innerText();
  await input.press("ArrowDown");
  await input.press("Enter");
  await expect(page.getByLabel(ticker + " relative weight")).toBeVisible();
  await input.fill(ticker);
  await expect(page.getByText(/already in this portfolio/)).toBeVisible();
  await input.press("Escape");
  await expect(input).toHaveValue("");
  await page.getByRole("button", { name: "Import", exact: true }).click();
  const paste = page.getByLabel("Quick paste portfolio tickers");
  await paste.fill("AAPL");
  await paste.press("Enter");
  await paste.pressSequentially("MSFT");
  await expect(paste).toHaveValue("AAPL\nMSFT");
  await expect(page.getByText(/will replace this portfolio/)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Choose CSV" })).toBeVisible();
});
