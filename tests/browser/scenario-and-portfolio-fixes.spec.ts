import { expect, test } from "@playwright/test";

const scenario = "/t/NVDA?tab=dcf&model=scenario";
const account = {
  user: { id: "fixture-user", email: "investor@example.test", name: "Investor", emailVerified: true },
  session: { id: "fixture-session", userId: "fixture-user", expiresAt: "2099-01-01T00:00:00Z" },
};

test("partial scenario links use the chosen valuation model's defaults", async ({ page }) => {
  await page.goto(scenario);
  const pe = page.getByRole("button", { name: "Earnings (P/E)", exact: true });
  await pe.click();
  const margin = await page.locator("#sc-margin").inputValue();
  const multiple = await page.locator("#sc-mult").inputValue();
  await page.goto(scenario + "&lens=pe&rev=11");
  await expect(pe).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#sc-growth")).toHaveValue("11");
  await expect(page.locator("#sc-margin")).toHaveValue(margin);
  await expect(page.locator("#sc-mult")).toHaveValue(multiple);
});

test("the journal can restore the latest save after an unsaved edit", async ({ page }) => {
  await page.goto(scenario);
  const note = page.getByRole("textbox", { name: "Optional thesis note" });
  await note.fill("Original assumptions");
  await page.getByRole("button", { name: "Save Thesis", exact: true }).click();
  await page.getByRole("button", { name: /Thesis Journal/ }).click();
  await note.fill("Unsaved revision");
  await page.getByRole("button", { name: "Restore", exact: true }).click();
  await expect(note).toHaveValue("Original assumptions");
});

test("filing takeaways match the selected disclosure category", async ({ page }) => {
  await page.goto("/t/AAPL/filings");
  const category = page.getByRole("button", { name: /^Executive Comp/ });
  const count = Number((await category.innerText()).match(/\d+/)?.[0]);
  expect(count).toBeGreaterThan(0);
  const articles = page.getByRole("article").getByRole("heading", { level: 3 });
  // The server-rendered button ignores clicks until the page hydrates.
  await expect(async () => {
    await category.click();
    await expect(articles).toHaveCount(count, { timeout: 500 });
  }).toPass();
  const bullets = page.locator("section").filter({
    has: page.getByRole("heading", { name: /Key takeaways/ }),
  }).last().getByRole("listitem");
  await expect(bullets.first()).toHaveText(/^Executive Comp:/);
  const headlines = await articles.allTextContents();
  for (const bullet of await bullets.allTextContents()) {
    expect(bullet).toMatch(/^Executive Comp:/);
    expect(headlines).toContain(bullet.replace(/^Executive Comp:\s*/, ""));
  }
});

test("Arena waits for the existing entry and recovers a failed lookup before offering a rebalance", async ({ page }) => {
  let reads = 0;
  const finish = Promise.withResolvers<void>();
  await page.route("**/api/auth/get-session*", route => route.fulfill({ json: account }));
  await page.route("**/api/arena/me", async route => {
    if (++reads === 1) return route.fulfill({ status: 503 });
    await finish.promise;
    return route.fulfill({ json: { portfolio: { id: "basket", handle: "owner", title: "My Basket", thesis: "My thesis", nav: 100 } } });
  });
  await page.goto("/portfolio?h=AAPL:34,MSFT:33,NVDA:33");
  await page.getByRole("status").filter({ hasText: "Could not load your Arena entry" }).getByRole("button").click();
  try {
    await expect(page.getByRole("status").filter({ hasText: "Loading Arena entry" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Publish to Arena" })).toHaveCount(0);
  } finally {
    finish.resolve();
  }
  await page.getByRole("button", { name: "Rebalance Arena Portfolio" }).click();
  await expect(page.getByLabel("Portfolio Title")).toHaveValue("My Basket");
  await expect(page.getByLabel("One-Sentence Thesis (optional)")).toHaveValue("My thesis");
});

test("shared assumptions retain saved precision and resetting removes them from the URL", async ({ page }) => {
  await page.goto(scenario);
  const growth = page.locator("#sc-growth");
  const base = await growth.inputValue();
  await page.goto(scenario + "&lens=pe&rev=12.4&m=74.9&exit=50&ref=note");
  await expect(growth).toHaveValue("12.4");
  await expect(page.locator("#sc-margin")).toHaveValue("74.9");
  await expect(page.locator("#sc-mult")).toHaveValue("50");
  await page.getByRole("button", { name: "Reset to Base" }).click();
  await expect(growth).toHaveValue(base);
  await page.reload();
  await expect(page.getByRole("button", { name: "Reset to Base" })).toHaveCount(0);
  await expect(growth).toHaveValue(base);
  const params = new URL(page.url()).searchParams;
  expect(params.get("ref")).toBe("note");
  for (const key of ["rev", "m", "exit", "lens"]) expect(params.has(key)).toBe(false);
});

test("an in-flight thesis save only confirms the revision that was submitted", async ({ page }) => {
  await page.route("**/api/auth/get-session*", route => route.fulfill({ json: account }));
  const submitted = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  await page.route("**/api/valuation-presets*", async route => {
    if (route.request().method() !== "PUT") return route.fulfill({ json: { preset: null, history: [] } });
    submitted.resolve();
    await finish.promise;
    return route.fulfill({ json: { preset: route.request().postDataJSON() } });
  });
  await page.goto(scenario);
  await expect(page.getByLabel("Showcase this thesis on my public investor profile")).toBeVisible();
  const note = page.getByLabel("Optional thesis note");
  await note.fill("First draft");
  await page.getByRole("button", { name: "Save Thesis", exact: true }).click();
  await submitted.promise;
  await note.fill("Second draft");
  finish.resolve();
  await expect(page.getByRole("button", { name: "Save Thesis", exact: true })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Saved", exact: true })).toHaveCount(0);
  await expect(note).toHaveValue("Second draft");
});
