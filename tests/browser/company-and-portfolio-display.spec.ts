import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

test("the company actions menu offers the requested text when clipboard access fails", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", { value: undefined }));
  await page.goto("/t/KRYS/sbc");
  await page.getByRole("button", { name: "More actions", exact: true }).click();
  await page.getByRole("menuitem", { name: /Markdown table/ }).click();
  const field = page.getByRole("textbox", { name: /Clipboard unavailable/ });
  await expect(field).toBeFocused();
  const summary = await field.inputValue();
  expect(summary).toContain("(KRYS)");
  expect(summary.split("\n").find(line => line.startsWith("| FY22 |"))).toContain("| N/A |");
  expect(await field.evaluate((element: HTMLTextAreaElement) => element.selectionEnd - element.selectionStart)).toBe(summary.length);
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

test("zero-revenue periods have unavailable ratios in the chart, ledger and CSV", async ({ page }) => {
  await page.goto("/t/KRYS/sbc");
  await page.locator('svg g[aria-label^="FY22: Reported FCF"]').focus();
  const bridge = page.getByRole("heading", { name: "True FCF bridge (FY22)" }).locator("xpath=ancestor::section[1]");
  await expect(bridge).toContainText("N/A of rev");
  await expect(bridge).not.toContainText(/Infinity|NaN|0\.0% margin/);
  const row = page.getByRole("row").filter({ has: page.getByRole("rowheader", { name: "FY22" }) });
  await expect(row.locator('[data-label="True Margin"]')).toHaveText("N/A");
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export CSV" }).click();
  const csv = await readFile((await (await download).path())!, "utf8");
  const [header, ...records] = csv.trim().split("\n").map(line => line.split(","));
  const record = records.find(cells => cells[1] === "FY22")!;
  expect(record[header.indexOf("True FCF Margin (%)")]).toBe("");
  expect(record[header.indexOf("SBC % Revenue")]).toBe("");
});

test("the stress panel applies a shock to the actual dollars in the top holding", async ({ page }) => {
  await page.goto("/portfolio?h=NVDA:50.2,MSFT:49.8");
  await page.getByRole("button", { name: "Dollar Value" }).click();
  await page.getByLabel("NVDA dollar allocation").fill("502000");
  await page.getByLabel("MSFT dollar allocation").fill("498000");
  await page.getByRole("button", { name: "Base", exact: true }).click();
  await page.getByRole("slider", { name: "Top holding drawdown shock percentage" }).press("ArrowLeft");
  await expect(page.getByText("−$25,100", { exact: true })).toBeVisible();
});
