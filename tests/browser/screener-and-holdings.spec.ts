import { expect, test, type Page } from "@playwright/test";

const account = {
  user: { id: "screen-owner", name: "Test", email: "owner@example.test", emailVerified: true },
  session: { id: "screen-session", userId: "screen-owner", expiresAt: "2099-01-01T00:00:00Z" },
};
const screen = { id: "scr_fixture", name: "My saved screen", filters: { cap: "2" }, updatedAt: "2026-12-01T00:00:00Z" };
async function signedIn(page: Page) {
  await page.route("**/api/auth/get-session*", route => route.fulfill({ json: account }));
}

test("bank multiple filters exclude REITs with otherwise qualifying book values", async ({ page }) => {
  await page.goto("/?sector=Real%20Estate%20%26%20REITs&ptbv=20");
  await expect(page.getByRole("combobox", { name: "Sector", exact: true })).toHaveValue("Real Estate & REITs");
  const empty = page.getByText("No companies match the active filters.");
  await expect(empty).toBeVisible();
  await page.goto("/?sector=Real%20Estate%20%26%20REITs&rotce=1");
  await expect(empty).toBeVisible();
  await page.goto("/?ptbv=20&rotce=1");
  // ZION has both tangible book and return on tangible equity in the fixture.
  await expect(page.getByRole("row").filter({ has: page.locator('a[href="/t/ZION"]') })).toBeVisible();
});

test("a full guest screen library keeps the oldest screen when another save is attempted", async ({ page }) => {
  await page.addInitScript(screen => {
    const saved = Array.from({ length: 15 }, (_, i) => ({ ...screen, id: 'local_' + i, name: 'Saved ' + i }));
    localStorage.setItem("amber:saved-screens:guest", JSON.stringify(saved));
  }, screen);
  await page.goto("/?cap=1");
  await expect(page.getByRole("button", { name: "Saved 14", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Save screen", exact: true }).click();
  await page.getByPlaceholder("Screen name...").fill("Sixteenth screen");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: /15 screens/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Saved 14", exact: true })).toBeVisible();
  expect(JSON.parse((await page.evaluate(() => localStorage.getItem("amber:saved-screens:guest")))!)).toHaveLength(15);
  await page.getByRole("button", { name: "Delete saved screen Saved 0", exact: true }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("button", { name: "Sixteenth screen", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Saved 14", exact: true })).toBeVisible();
});

test("an unavailable account-screen response preserves the owner's cached screens", async ({ page }) => {
  await signedIn(page);
  await page.addInitScript(screen => {
    localStorage.setItem("amber:saved-screens:screen-owner", JSON.stringify([screen]));
  }, screen);
  await page.route("**/api/saved-screens", route => route.fulfill({ json: { authenticated: false, screens: [] } }));
  const loaded = page.waitForResponse(response => response.url().endsWith("/api/saved-screens"));
  await page.goto("/?cap=1");
  await (await loaded).finished();
  await expect(page.getByRole("button", { name: screen.name, exact: true })).toBeVisible();
});

test("a rejected account-screen deletion leaves the screen available for retry", async ({ page }) => {
  await signedIn(page);
  await page.route("**/api/saved-screens", route => route.fulfill({ json: { authenticated: true, screens: [screen] } }));
  let available = false;
  await page.route("**/api/saved-screens?*", route => route.fulfill(
    available ? { json: { ok: true, deleted: screen.id } } : { status: 503 }
  ));
  await page.goto("/?cap=1");
  await page.getByRole("button", { name: "Delete saved screen " + screen.name }).click();
  await expect(page.getByRole("alert").filter({ hasText: /delete/i })).toBeVisible();
  const saved = page.getByRole("button", { name: screen.name, exact: true });
  await expect(saved).toBeVisible();
  available = true;
  await page.getByRole("button", { name: "Delete saved screen " + screen.name }).click();
  await expect(saved).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem("amber:saved-screens:screen-owner"))).toBe("[]");
});

test("share screen offers its URL when clipboard access is denied", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", {
    configurable: true, value: { writeText: async () => { throw new Error("Clipboard denied"); } },
  }));
  await page.goto("/?cap=1");
  await page.getByRole("button", { name: "Share screen", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Screen link" })).toHaveValue(page.url());
});

test("a newly added dollar holding retains its allocation through a unit round trip", async ({ page }) => {
  await page.goto("/portfolio?h=AAPL:100");
  await expect(page.getByLabel("AAPL relative weight")).toHaveValue("100");
  await page.getByRole("button", { name: "Dollar Value", exact: true }).click();
  await page.getByLabel("AAPL dollar allocation").fill("10000");
  const picker = page.getByLabel("Add ticker to portfolio");
  await picker.fill("MSFT");
  await picker.press("Enter");
  const msft = page.getByLabel("MSFT dollar allocation");
  await expect(msft).toHaveValue("10000");
  await page.getByRole("button", { name: "Weights", exact: true }).click();
  await page.getByRole("button", { name: "Dollar Value", exact: true }).click();
  await expect(msft).toHaveValue("10000");
  await expect(page.getByLabel("AAPL dollar allocation")).toHaveValue("10000");
});

test("portfolio drift warnings name only holdings with a positive allocation", async ({ page }) => {
  await page.addInitScript(() => {
    const preset = { lens: "fcf", revGrowth: 45, targetMargin: 75, exitMultiple: 20, updatedAt: "2026-12-01T00:00:00Z" };
    localStorage.setItem("amber-valuation-presets-v1:guest", JSON.stringify({
      MSFT: { ...preset, ticker: "MSFT" }, AAPL: { ...preset, ticker: "AAPL" },
    }));
  });
  await page.goto("/portfolio?h=MSFT:0,AAPL:100");
  await expect(page.getByLabel("MSFT relative weight")).toHaveValue("0");
  await expect(page.getByText(/Thesis drift detected:/)).toContainText("1 holding (AAPL)");
});

test("reopening a custom screen restores its discovery lens, sort and search", async ({ page }) => {
  await page.goto("/?lens=underpriced&cap=1&sort=marketCap&dir=asc");
  const search = page.getByRole("searchbox", { name: "Filter companies table" });
  await search.fill("NVDA");
  await page.getByRole("button", { name: "Save screen", exact: true }).click();
  await page.getByPlaceholder("Screen name...").fill("Smallest first");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const saved = page.getByRole("button", { name: "Smallest first", exact: true });
  await expect(saved).toBeVisible();
  await page.goto("/?cap=10");
  await saved.click();
  await expect(search).toHaveValue("NVDA");
  await expect.poll(() => Object.fromEntries(new URL(page.url()).searchParams)).toMatchObject({
    lens: "underpriced", cap: "1", sort: "marketCap", dir: "asc",
  });
});

test("Explore defers its index, preserves the first page on failure and retries", async ({ page }) => {
  const requests: string[] = [];
  await page.route("**/api/search-index**", route => {
    requests.push(new URL(route.request().url()).pathname);
    return requests.length === 1 ? route.abort() : route.continue();
  });
  await page.goto("/");
  const more = page.getByRole("button", { name: "Show 40 more" });
  await expect(more).toBeVisible();
  await page.evaluate(() => new Promise<void>(resolve => requestIdleCallback(() => resolve())));
  expect(requests).toEqual([]);
  await more.click();
  await expect(page.getByText("Could not load all companies.", { exact: false })).toBeVisible();
  await expect(page.locator("tbody tr:has(a)")).toHaveCount(30);
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(page.getByText(/^Showing 70 of /)).toBeVisible();
  await page.getByLabel("Filter companies table").fill("ZION");
  await expect(page.locator('tbody a[href="/t/ZION"]')).toBeVisible();
  expect(requests).toEqual(["/api/search-index/explore", "/api/search-index/explore"]);
});
