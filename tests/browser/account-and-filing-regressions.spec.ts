import { expect, test } from "@playwright/test";

const account = {
  user: { id: "current-owner", name: "Current Owner", email: "owner@example.test", emailVerified: true },
  session: { id: "owner-session", userId: "current-owner", expiresAt: "2099-01-01T00:00:00Z" },
};

test("sign-in options recover after a temporary provider lookup failure", async ({ page }) => {
  let reads = 0;
  await page.route("**/api/auth/providers", route => ++reads === 1
    ? route.fulfill({ status: 503 }) : route.fulfill({ json: { github: true, google: false } }));
  await page.goto("/contact");
  await page.getByRole("button", { name: "Sign In", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Try again" }).click();
  await expect(dialog.getByRole("button", { name: "Continue with GitHub" })).toBeVisible();
});

test("a previous visitor's cached handle never appears in the account menu", async ({ page }) => {
  const finish = Promise.withResolvers<void>();
  const reading = Promise.withResolvers<void>();
  await page.addInitScript(() => localStorage.setItem("amber-profile-handle", "PreviousOwner"));
  await page.route("**/api/auth/get-session*", route => route.fulfill({ json: account }));
  await page.route("**/api/account/profile", async route => {
    reading.resolve();
    await finish.promise;
    await route.fulfill({ json: { authenticated: true, user: { handle: "CurrentOwner" } } });
  });
  await page.goto("/contact");
  await reading.promise;
  try {
    await expect(page.getByText("PreviousOwner", { exact: true })).toHaveCount(0);
  } finally {
    finish.resolve();
  }
  await page.getByRole("button", { name: "Account menu" }).click();
  await expect(page.getByRole("menuitem", { name: "Public Profile" })).toHaveAttribute("href", "/u/CurrentOwner");
});

test("settings recovers failed profile, digest, alert, and sign-out requests in one workspace", async ({ page }) => {
  const prefs = { watchlistDigest: false, includeFilingDiffs: false, includeForm4Buys: false,
    includeForm8k: true, includeValuationTriggers: true, valuationIrrThreshold: 20 };
  const writes: unknown[] = [];
  let profileRecovered = false;
  let prefReads = 0;
  let alertReads = 0;
  await page.route("**/api/auth/get-session*", route => route.fulfill({ json: account }));
  await page.route("**/api/account/profile", route => profileRecovered
    ? route.fulfill({ json: { authenticated: true, user: { handle: "original", avatarIcon: "rocket" } } })
    : route.fulfill({ status: 503 }));
  await page.route("**/api/alerts/preferences", route => {
    if (route.request().method() === "PUT") {
      writes.push(route.request().postDataJSON());
      return route.fulfill({ json: { ok: true } });
    }
    return ++prefReads === 1 ? route.fulfill({ status: 503 }) :
      route.fulfill({ json: { authenticated: true, preferences: prefs } });
  });
  await page.route("**/api/alerts", route => ++alertReads === 1
    ? route.fulfill({ status: 503 })
    : route.fulfill({ json: { authenticated: true, tickers: ["AAPL"] } }));
  await page.route("**/api/auth/sign-out", route => route.fulfill({ status: 503, json: { message: "Try later" } }));

  await page.goto("/settings");

  const profile = page.getByRole("heading", { name: "Profile & Nickname" }).locator("xpath=ancestor::section[1]");
  await expect(profile.getByText("Could not load your profile.")).toBeVisible();
  await expect(profile.getByRole("textbox")).toHaveCount(0);
  profileRecovered = true;
  await profile.getByRole("button", { name: "Try again" }).click();
  await expect(profile.getByRole("textbox")).toHaveValue("original");
  await expect(profile.getByRole("button", { name: "Select Rocket icon" })).toHaveAttribute("aria-pressed", "true");

  const digestRetry = page.getByRole("status").filter({ hasText: "Could not load Watchlist Digest" });
  await expect(digestRetry).toBeVisible();
  await digestRetry.getByRole("button", { name: "Try again" }).click();
  await page.getByRole("switch", { name: "Toggle Daily Watchlist Digest" }).click();
  await expect(page.getByText(/Watchlist Digest enabled/)).toBeVisible();
  expect(writes).toEqual([{ ...prefs, watchlistDigest: true }]);

  const alertStatus = page.getByRole("status").filter({ hasText: "Could not load your filing alerts." });
  await expect(alertStatus).toBeVisible();
  await expect(page.getByText(/No active filing alerts/)).toHaveCount(0);
  await alertStatus.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("button", { name: "Unsubscribe from AAPL filing alerts" })).toBeVisible();

  const signOut = page.getByRole("button", { name: "Sign out", exact: true });
  await signOut.click();
  await expect(signOut.locator("..").getByRole("alert")).toContainText("Could not sign out");
  await expect(signOut).toBeEnabled();
});

test("subscribing in the filings panel updates the header alert control", async ({ page }) => {
  await page.route("**/api/auth/get-session*", route => route.fulfill({ json: account }));
  await page.route("**/api/alerts", route => route.fulfill({ json: route.request().method() === "POST"
    ? { subscribed: true } : { authenticated: true, tickers: [] } }));
  await page.goto("/t/SHOP/filings");
  await page.getByRole("button", { name: "Alert me on next filing" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("textbox", { name: "Email address" })).toHaveValue(account.user.email);
  await dialog.getByRole("button", { name: "Track SHOP" }).click();
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("button", { name: "Alerts On" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Tracking SHOP filings" })).toBeVisible();
});

test("comparison history omits ratios for KRYS's pre-revenue years", async ({ request }) => {
  const response = await request.get("/api/compare-history?tickers=KRYS");
  expect(response.ok()).toBe(true);
  const { series: [company] } = await response.json();
  expect(company.points).toContainEqual(expect.objectContaining({
    fiscalYear: "FY22", revenue: 0, trueFcfMargin: null, sbcPctRevenue: null,
  }));
  expect(company.points).toContainEqual(expect.objectContaining({ fiscalYear: "FY23", sbcPctRevenue: expect.any(Number) }));
});

test("sign-out failure allows retry and successful sign-out clears the filing alert draft", async ({ page }) => {
  let signedIn = true;
  let attempts = 0;
  await page.route("**/api/auth/get-session*", route => route.fulfill({ json: signedIn ? account : null }));
  await page.route("**/api/account/profile", route => route.fulfill({ json: { user: { handle: "CurrentOwner" } } }));
  await page.route("**/api/alerts", route => route.fulfill({ json: { authenticated: signedIn, tickers: [] } }));
  await page.route("**/api/auth/sign-out", route => {
    if (++attempts === 1) return route.fulfill({ status: 503, json: { message: "Try later" } });
    signedIn = false;
    return route.fulfill({ json: { success: true } });
  });
  await page.goto("/t/SHOP/filings");
  const openAlert = page.getByRole("button", { name: "Alert me on next filing" });
  await page.getByRole("button", { name: "Account menu" }).waitFor();
  await openAlert.click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Email address").fill("draft@example.test");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Account menu" }).click();
  const signOut = page.getByRole("menuitem", { name: "Sign out" });
  await signOut.click();
  await expect(page.getByRole("menu").getByRole("alert")).toContainText("Could not sign out");
  await signOut.click();
  await expect(page.getByRole("button", { name: "Sign In", exact: true })).toBeVisible();
  await openAlert.click();
  await expect(dialog.getByLabel("Email address")).toHaveValue("");
});
