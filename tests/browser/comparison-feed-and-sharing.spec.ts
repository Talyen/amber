import { expect, test } from "@playwright/test";

test("an unavailable shared comparison can be recovered by adding a company", async ({ page }) => {
  await page.goto("/compare?t=UNKNOWN");
  await expect(page.getByText(/No covered companies selected/)).toBeVisible();
  await expect(page).toHaveURL(/\?t=UNKNOWN$/);
  await expect(page.getByRole("button", { name: "Share / Export" })).toBeDisabled();
  const add = page.getByRole("textbox", { name: "Add company to comparison" });
  await add.fill("NVDA");
  await add.press("Enter");
  await expect(page).toHaveURL(/\?t=NVDA$/);
  await expect(page.getByRole("button", { name: "Share / Export" })).toBeEnabled();
});

test("a three-year gap occupies three times the distance of a single year", async ({ page }) => {
  const points = ["FY21", "FY22", "FY25"].map((fiscalYear, i) => ({
    fiscalYear, revenue: 20, trueFcfMargin: 7 + i, sbcPctRevenue: 2, dilutedShares: 3,
  }));
  await page.route("**/api/compare-history?*", route => route.fulfill({
    json: { series: [{ ticker: "NVDA", name: "Nvidia", points }] },
  }));
  await page.goto("/compare?t=NVDA");
  const chart = page.getByRole("img", { name: /5-year.*comparison chart/ });
  await expect(chart.locator("circle")).toHaveCount(3);
  const xs = await chart.locator("circle").evaluateAll(nodes => nodes.map(node => Number(node.getAttribute("cx"))));
  expect(xs[2] - xs[1]).toBeCloseTo(3 * (xs[1] - xs[0]));
  await expect(chart.getByText("FY2022", { exact: true })).toHaveAttribute("x", String(xs[1]));
});

test("failed watchlist headlines can be retried in the same edition", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("amber-watchlist-v1", JSON.stringify(["NVDA"])));
  let available = false;
  await page.route("**/api/watchlist-news?tickers=NVDA&scope=watchlist", route => route.fulfill(
    available ? { json: { items: [{ title: "Nvidia opens a new office", tickers: ["NVDA"], source: "Reuters",
      link: "https://example.org/nvda", pubDate: "Tue, 01 Dec 2026 15:00:00 GMT", tier: 1 }] } }
      : { status: 503, json: {} }));
  await page.goto("/feed");
  await expect(page.getByText("Market headlines are temporarily unavailable.")).toBeVisible();
  available = true;
  await page.getByRole("button", { name: "Retry headlines" }).click();
  await expect(page.getByText("Nvidia opens a new office")).toBeVisible();
  await expect(page.getByRole("button", { name: /My Watchlist/ })).toHaveAttribute("aria-pressed", "true");
});

test("metric help stays open after a click and supports keyboard dismissal", async ({ page }) => {
  await page.goto("/embed/NVDA?chart=reverse-dcf");
  const hint = page.getByRole("button", { name: /^What is / }).first();
  await hint.hover();
  await expect(page.getByRole("tooltip")).toBeVisible();
  await hint.click();
  await page.mouse.move(0, 0);
  await expect(page.getByRole("tooltip")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await hint.press("Tab");
  await hint.focus();
  await expect(page.getByRole("tooltip")).toBeVisible();
});

test("public theses show the model's fair value to the cent", async ({ page }) => {
  await page.route("**/api/community-theses", route => route.fulfill({ json: [{
    ticker: "NVDA", companyName: "Nvidia", lens: "fcf", revGrowth: 4, targetMargin: 5, exitMultiple: 6,
    fairValueToday: 0.42, irrPct: null, handle: "Researcher", updatedAt: "2026-12-01",
  }] }));
  await page.goto("/arena");
  await expect(page.getByRole("link", { name: "Thesis value $0.42 →" })).toBeVisible();
});

test("search advertises the working Windows keyboard shortcut", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "platform", { value: "Win32" }));
  await page.goto("/feed");
  await expect(page.getByRole("button", { name: "Search tickers" }).locator("kbd")).toHaveText("Ctrl K");
  await page.keyboard.press("Control+k");
  await expect(page.getByRole("combobox", { name: "Search companies" })).toBeVisible();
});

test("email signup keeps the submitted address visible until the request finishes", async ({ page }) => {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/digest-subscribe", async route => {
    await ready;
    await route.fulfill({ status: 400, json: { error: "Please check your email address." } });
  });
  await page.goto("/feed");
  const field = page.getByLabel("Email address", { exact: true });
  await field.fill("reader@example.test");
  await page.getByRole("button", { name: "Subscribe", exact: true }).click();
  try {
    await expect(field).not.toBeEditable();
    await expect(field).toHaveValue("reader@example.test");
  } finally {
    release();
  }
  await expect(field).toBeEditable();
  await expect(page.getByText("Please check your email address.")).toBeVisible();
});
