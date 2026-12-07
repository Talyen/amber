import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

test("a profile read failure cannot overwrite a saved avatar during a nickname edit", async ({ page }) => {
  const user = { id: "owner", name: "Owner", email: "owner@example.test", emailVerified: true };
  await page.route("**/api/auth/get-session*", route => route.fulfill({
    json: { user, session: { id: "session", userId: user.id, expiresAt: "2099-01-01T00:00:00Z" } },
  }));
  let recovered = false;
  await page.route("**/api/account/profile", route => recovered
    ? route.fulfill({ json: { authenticated: true, user: { handle: "original", avatarIcon: "rocket" } } })
    : route.fulfill({ status: 503 }));
  await page.goto("/settings");
  const profile = page.getByRole("heading", { name: "Profile & Nickname" }).locator("xpath=ancestor::section[1]");
  await expect(profile.getByText("Could not load your profile.")).toBeVisible();
  await expect(profile.getByRole("textbox")).toHaveCount(0);
  recovered = true;
  await profile.getByRole("button", { name: "Try again" }).click();
  await expect(profile.getByRole("textbox")).toHaveValue("original");
  await expect(profile.getByRole("link", { name: "View /u/original" })).toHaveAttribute("href", "/u/original");
  await expect(profile.getByRole("button", { name: "Select Rocket icon" })).toHaveAttribute("aria-pressed", "true");
});

test("the company actions menu offers the requested text when clipboard access fails", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", { value: undefined }));
  await page.goto("/t/KRYS/sbc");
  await page.getByRole("button", { name: "More actions", exact: true }).click();
  await page.getByRole("menuitem", { name: /Markdown table/ }).click();
  const field = page.getByRole("textbox", { name: /Clipboard unavailable/ });
  await expect(field).toBeFocused();
  const summary = await field.inputValue();
  expect(summary).toContain("(KRYS)");
  expect(summary.split("\n").find(line => line.startsWith("| FY22 |"))).toContain("| — |");
  expect(await field.evaluate((element: HTMLTextAreaElement) => element.selectionEnd - element.selectionStart)).toBe(summary.length);
});

test("bank share menus omit the unavailable True FCF card", async ({ page }) => {
  await page.goto("/t/JPM/sbc");
  await page.getByRole("button", { name: "More actions", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: /Copy page link/ })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /Download PNG card/ })).toHaveCount(0);
});

test("numeric shortcuts respect modal focus", async ({ page }) => {
  await page.goto("/t/MSFT/sbc");
  await page.getByRole("button", { name: "Search tickers" }).click();
  const close = page.getByRole("button", { name: "Close search" });
  await close.focus();
  await close.press("5");
  await close.click();
  await expect(page.locator("#tab-fcf")).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("5");
  await expect(page.locator("#tab-insiders")).toHaveAttribute("aria-selected", "true");
});

test("income above operating profit is drawn on a common scale", async ({ page }) => {
  await page.goto("/embed/GOOGL?chart=sankey&period=FY25");
  const chart = page.getByRole("img", { name: "GOOGL signed revenue breakdown" });
  const netIncome = chart.locator("g").filter({ has: page.getByText("Net income", { exact: true }) }).last();
  const operatingIncome = chart.locator("g").filter({ has: page.getByText("Operating income", { exact: true }) }).last();
  expect(Number(await netIncome.locator("rect").getAttribute("width")))
    .toBeGreaterThan(Number(await operatingIncome.locator("rect").getAttribute("width")));
});

test("zero-revenue periods have unavailable ratios in the chart, ledger and CSV", async ({ page }) => {
  await page.goto("/t/KRYS/sbc");
  await page.locator('svg g[aria-label^="FY22: Reported FCF"]').focus();
  const bridge = page.getByRole("heading", { name: "True FCF bridge (FY22)" }).locator("xpath=ancestor::section[1]");
  await expect(bridge).toContainText("— of rev");
  await expect(bridge).not.toContainText(/Infinity|NaN|0\.0% margin/);
  const row = page.getByRole("row").filter({ has: page.getByRole("rowheader", { name: "FY22" }) });
  await expect(row.locator('[data-label="True Margin"]')).toHaveText("—");
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export CSV" }).click();
  const csv = await readFile((await (await download).path())!, "utf8");
  const [header, ...records] = csv.trim().split("\n").map(line => line.split(","));
  const record = records.find(cells => cells[1] === "FY22")!;
  expect(record[header.indexOf("True FCF Margin (%)")]).toBe("");
  expect(record[header.indexOf("SBC % Revenue")]).toBe("");
});

test("a bank scenario flags return assumptions outside the model range", async ({ page }) => {
  await page.goto("/t/ZION/valuation");
  const input = page.getByLabel("Return on tangible equity (%)");
  const section = input.locator("xpath=ancestor::section[1]");
  for (const value of ["30", "-1"]) {
    await input.fill(value);
    await expect(section).toContainText("between 0% and 25%");
    await expect(section).toContainText("Unavailable");
  }
  await input.fill("25");
  await expect(section).toContainText(/\$[\d.]+ per share/);
});

test("the stress panel applies a shock to the actual dollars in the top holding", async ({ page }) => {
  await page.goto("/portfolio?h=NVDA:50.2,MSFT:49.8");
  await page.getByRole("button", { name: "Dollar Value" }).click();
  await page.getByLabel("NVDA dollar allocation").fill("502000");
  await page.getByLabel("MSFT dollar allocation").fill("498000");
  await page.getByRole("button", { name: "Base", exact: true }).click();
  await page.getByRole("slider", { name: "Top holding drawdown shock percentage" }).press("ArrowLeft");
  await expect(page.getByText("-$25,100", { exact: true })).toBeVisible();
});

test("a fractional holding with a published valuation counts toward coverage", async ({ page }) => {
  await page.goto("/portfolio?h=NVDA:0.3,JPM:99.7");
  await expect(page.getByText(/Fair value estimates cover 0\.3% of portfolio weight/)).toBeVisible();
});
