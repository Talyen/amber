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

test("follow a company, retry its watchlist headlines and unfollow after navigating back", async ({ page }) => {
  await page.goto("/t/NVDA");
  await page.getByRole("button", { name: "Follow", exact: true }).click();
  await expect(page.getByRole("button", { name: "Following", exact: true })).toBeVisible();
  let available = false;
  await page.route("**/api/watchlist-news?tickers=NVDA", route => route.fulfill(
    available ? { json: { items: [{ title: "Nvidia opens a new office", tickers: ["NVDA"], source: "Reuters",
      link: "https://example.org/nvda", pubDate: "Tue, 01 Dec 2026 15:00:00 GMT", tier: 1 }] } }
      : { status: 503, json: {} }));
  await page.goto("/feed");
  await expect(page.getByText("Market headlines are temporarily unavailable.")).toBeVisible();
  available = true;
  await page.getByRole("button", { name: "Retry headlines" }).click();
  await expect(page.getByText("Nvidia opens a new office")).toBeVisible();
  await expect(page.getByRole("button", { name: /My watchlist/ })).toHaveAttribute("aria-pressed", "true");
  await page.goBack();
  await page.getByRole("button", { name: "Following", exact: true }).click();
  await page.reload();
  await expect(page.getByRole("button", { name: "Follow", exact: true })).toBeEnabled();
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

test("arena renders community theses from the server without a client API request", async ({ page }) => {
  let communityRequests = 0;
  await page.route("**/api/community-theses*", route => {
    communityRequests += 1;
    return route.fulfill({ json: [] });
  });
  await page.goto("/arena");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  expect(communityRequests).toBe(0);
});

test("Ctrl K opens search and only a committed Enter navigates to the company", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "platform", { value: "Win32" }));
  await page.goto("/feed");
  await expect(page.getByRole("button", { name: "Search tickers" }).locator("kbd")).toHaveText("Ctrl K");
  await page.keyboard.press("Control+k");
  const search = page.getByRole("combobox", { name: "Search companies" });
  await search.fill("NVDA");
  await expect(page.getByRole("option", { name: /NVDA/ }).first()).toBeVisible();
  await search.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  await expect(search).toBeVisible();
  await search.press("Enter");
  await expect(page).toHaveURL(/\/t\/NVDA/);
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

test("cached pages hydrate on a later day and across the new year", async ({ browser }) => {
  const context = await browser.newContext({ timezoneId: "America/Los_Angeles" });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.clock.setFixedTime(new Date(Date.UTC(new Date().getUTCFullYear() + 1, 0, 2, 20)));
  for (const path of ["/feed", "/rankings"]) {
    await page.goto(path);
    await page.waitForLoadState("load");
    if (path === "/feed") await expect(page.getByText(/^\w+day, Jan 2, \d{4}$/)).toBeVisible();
  }
  expect(errors).toEqual([]);
  await context.close();
});

test("cached dates hydrate when the browser is in another year", async ({ browser }) => {
  const context = await browser.newContext();
  const errors: string[] = [];
  const builtIn = new Date().getUTCFullYear();
  // Fixture dates stay fixed, so one of these years always labels them differently from the build.
  for (const year of [builtIn - 1, builtIn + 1]) {
    await context.clock.setFixedTime(new Date(Date.UTC(year, 5, 2, 20)));
    // Most of each visit is spent waiting for the network to settle, so the pages load together.
    await Promise.all(["/", "/lenses/underpriced", "/t/NVDA", "/t/NVDA/valuation", "/t/NVDA/filings", "/t/NVDA/insiders", "/embed/NVDA", "/portfolio"].map(async (path) => {
      const page = await context.newPage();
      page.on("pageerror", (error) => errors.push(`${path} in ${year}: ${error.message}`));
      const response = await page.goto(path);
      expect(response?.ok(), path).toBe(true);
      await page.waitForLoadState("networkidle");
      await page.close();
    }));
  }
  expect(errors).toEqual([]);
  await context.close();
});

test("the enforced content policy allows Amber's own pages and blocks other origins", async ({ page }) => {
  await page.addInitScript(() => {
    const blocked: string[] = [];
    Object.assign(window, { blocked });
    document.addEventListener("securitypolicyviolation", (event) => blocked.push(event.blockedURI));
  });
  const blocked = () => page.evaluate(() => (window as unknown as { blocked: string[] }).blocked);
  for (const path of ["/", "/t/NVDA", "/widgets", "/embed/NVDA"]) {
    const response = await page.goto(path);
    expect(response?.headers()["content-security-policy"]).toContain("default-src 'self'");
    expect(await blocked(), path).toEqual([]);
  }
  await page.evaluate(() => fetch("https://example.test/").catch(() => undefined));
  await expect.poll(blocked).toEqual(["https://example.test/"]);
});
