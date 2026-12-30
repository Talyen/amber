import { randomUUID } from "node:crypto";
import { accountCookie, accountHeaders, expect, test } from "./fixtures";

test.skip(!process.env.AMBER_TEST_POSTGRES_URL, "Requires disposable local Postgres.");

test("save a portfolio, reopen it as its owner and keep it private from other accounts", async ({ page, request, baseURL }) => {
  const holdings = [{ ticker: "NVDA", value: 2500 }];
  const headers = accountHeaders("owner");
  const portfolio = "/api/portfolio";
  const readOther = async () => (await request.get(portfolio, { headers: accountHeaders("reader") })).json();
  const other = await readOther();
  expect(other.authenticated).toBe(true);
  const saved = await request.put(portfolio, { headers, data: { inputMode: "dollars", holdings } });
  expect(await saved.json()).toMatchObject({ ok: true, portfolio: { holdings } });
  await page.context().addCookies([{ ...accountCookie("owner"), url: baseURL! }]);
  await page.goto("/portfolio");
  const dollars = page.getByRole("spinbutton", { name: "NVDA dollar allocation" });
  await expect(dollars).toHaveValue("2500");
  await dollars.fill("3456.78");
  await page.getByRole("button", { name: "Save Portfolio", exact: true }).click();
  await expect(page.getByRole("button", { name: "Saved", exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/portfolio$/);
  expect(await (await request.get(portfolio, { headers })).json()).toMatchObject({
    portfolio: { inputMode: "dollars", holdings: [{ ticker: "NVDA", value: 3456.78 }] },
  });
  await page.reload();
  await expect(dollars).toHaveValue("3456.78");
  expect(await readOther()).toEqual(other);
  expect(await (await request.get(portfolio)).json()).toEqual({ authenticated: false, portfolio: null });
  expect((await request.put(portfolio, { data: { holdings } })).status()).toBe(401);

  const weighted = { inputMode: "weight", holdings: [{ ticker: "NVDA", value: 0.004 }] };
  expect((await request.put(portfolio, { headers, data: weighted })).ok()).toBe(true);
  expect(await (await request.get(portfolio, { headers })).json()).toMatchObject({ portfolio: weighted });

  const cleared = await request.put(portfolio, { headers, data: { inputMode: "dollars", holdings: [] } });
  expect(cleared.ok()).toBe(true);
  expect(await (await request.get(portfolio, { headers })).json())
    .toMatchObject({ authenticated: true, portfolio: { inputMode: "dollars", holdings: [] } });
});

test("portfolio validation rejects the entire edit without overwriting saved holdings", async ({ request }) => {
  const headers = accountHeaders("reader");
  const path = "/api/portfolio";
  const save = (holdings: unknown) => request.put(path, { headers, data: { inputMode: "dollars", holdings } });
  const read = async () => (await request.get(path, { headers })).json();
  const limit = Array.from({ length: 40 }, (_, index) => ({ ticker: `FIX${index}`, value: 100 + index }));
  expect((await save(limit)).ok()).toBe(true);
  const previous = await read();
  expect(previous).toMatchObject({ portfolio: { inputMode: "dollars", holdings: limit } });

  const valid = { ticker: "AAPL", value: 25 };
  for (const holdings of [
    [...limit, valid],
    [valid, { ticker: " aapl ", value: 50 }],
    [valid, { ticker: "MSFT", value: -1 }],
    [valid, { ticker: "MSFT", value: " " }],
    [valid, { ticker: "MSFT", value: true }],
    [valid, null],
  ]) {
    const rejected = await save(holdings);
    expect(rejected.status(), JSON.stringify(holdings.at(-1))).toBe(400);
    if (holdings.length > limit.length) expect((await rejected.json()).error).toMatch(/40 holdings/);
    expect(await read()).toEqual(previous);
  }
});

test("filing alert retries share a confirmation link and only an explicit, timely POST activates it", async ({ db, request, page }) => {
  test.skip(process.env.AMBER_TEST_DIGEST_RESEND !== "1", "Requires simulated email delivery.");
  const email = "owner@example.test";
  const path = "/api/alerts";
  const subscribe = async () => {
    const response = await request.post(path, { data: { email, ticker: "NVDA" } });
    expect(response.status(), await response.text()).toBe(202);
  };
  const active = async () => (await (await request.get(path, { headers: accountHeaders("owner") })).json()).tickers;
  const messages = async () => (await db.query(`
    SELECT message->>'html' AS html, attempts FROM fixture_resend_messages
    WHERE message->'to'->>0 = $1 AND idempotency_key LIKE 'filing-alert-confirm/%'
    ORDER BY attempts DESC
  `, [email])).rows;
  const link = (html: string) => {
    const url = new URL(html.match(/href="([^"]+)"/)![1].replaceAll("&amp;", "&"));
    return url.pathname + url.search;
  };
  // A Playwright retry uses the same database, even in a fresh worker.
  await db.query("DELETE FROM alert_subscriptions WHERE email = $1 AND ticker = 'NVDA'", [email]);
  await db.query("DELETE FROM fixture_resend_messages WHERE message->'to'->>0 = $1 AND idempotency_key LIKE 'filing-alert-confirm/%'", [email]);
  await Promise.all([subscribe(), subscribe()]);
  const pending = await messages();
  expect(pending.map(row => row.attempts)).toEqual([2]);
  const oldLink = link(pending[0].html);
  await db.query("UPDATE alert_subscriptions SET confirmation_expires_at = now() - interval '1 minute' WHERE email = $1 AND ticker = 'NVDA'", [email]);
  await page.goto(oldLink);
  const confirm = page.getByRole("button", { name: "Confirm subscription" });
  const expired = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/api/alerts/manage"));
  await confirm.click();
  expect((await expired).status()).toBe(410);
  await expect(page.getByRole("heading", { name: /expired or was already used/ })).toBeVisible();

  await subscribe();
  const renewed = await messages();
  expect(renewed.map(row => row.attempts)).toEqual([2, 1]);
  const newLink = link(renewed[1].html);
  expect(newLink).not.toBe(oldLink);
  await page.goto(newLink);
  expect(await active()).not.toContain("NVDA");
  await confirm.click();
  await expect(page.getByRole("heading", { name: "Filing alerts confirmed" })).toBeVisible();
  expect(await active()).toContain("NVDA");
  await subscribe();
  expect(await messages()).toEqual(renewed);
});

test("a verified user cannot subscribe to filing alerts while email delivery is unconfigured", async ({ request }) => {
  test.skip(process.env.AMBER_TEST_DIGEST_RESEND === "1", "Requires the email sender to be disabled.");
  const headers = accountHeaders("reader");
  const path = "/api/alerts";
  for (const data of [{ ticker: "AAPL" }, { scope: "watchlist" }]) {
    const response = await request.post(path, { headers, data });
    expect(response.status()).toBe(503);
  }
  expect(await (await request.get(path, { headers })).json()).toMatchObject({ tickers: [], authenticated: true });
});

test("unpublishing removes a note from fresh ticker and profile reads after warming both routes", async ({ request, page }) => {
  const headers = accountHeaders("owner");
  const tickerPage = "/t/NVDA";
  const profilePage = "/u/FixtureOwner";
  const publicTheses = "/api/community-theses?ticker=NVDA";
  const feedTheses = "/api/community-theses";
  const write = "/api/valuation-presets";
  const thesis = {
    ticker: "NVDA", lens: "fcf", revGrowth: 12, targetMargin: 20, exitMultiple: 18,
    thesisNote: "Public fixture thesis the owner later revokes", isPublic: true,
  };

  expect((await request.put(write, { headers, data: thesis })).ok()).toBe(true);
  for (const path of [publicTheses, feedTheses]) {
    const response = await request.get(path);
    expect(response.headers()["cache-control"]).toBe("private, no-store");
    expect(await response.json()).toEqual([expect.objectContaining({ thesisNote: thesis.thesisNote })]);
  }
  expect(await (await request.get(tickerPage)).text()).not.toContain(thesis.thesisNote);
  expect(await (await request.get(profilePage)).text()).toContain(thesis.thesisNote);
  expect(await (await request.get("/arena")).text()).toContain(thesis.thesisNote);

  await page.goto(`${tickerPage}?tab=dcf&model=scenario`);
  const community = page.getByRole("button", { name: "Community Theses" });
  await community.click();
  await expect(page.getByText(thesis.thesisNote, { exact: true })).toBeVisible();
  await community.click();

  expect((await request.put(write, { headers, data: { ...thesis, isPublic: false } })).ok()).toBe(true);
  for (const path of [publicTheses, feedTheses]) {
    expect(await (await request.get(path)).json()).toEqual([]);
  }
  expect(await (await request.get(tickerPage)).text()).not.toContain(thesis.thesisNote);
  expect(await (await request.get("/arena")).text()).not.toContain(thesis.thesisNote);
  await page.goto(profilePage);
  await expect(page.getByRole("heading", { name: "FixtureOwner", exact: true })).toBeVisible();
  await expect(page.getByText("0 published valuation theses")).toBeVisible();
  await expect(page.getByText(thesis.thesisNote)).toHaveCount(0);
  await page.goto(`${tickerPage}?tab=dcf&model=scenario`);
  await community.click();
  await expect(page.getByText("No published theses for this company.")).toBeVisible();
  await expect(page.getByText(thesis.thesisNote, { exact: true })).toHaveCount(0);
  expect(await (await request.get(`${write}?ticker=NVDA`, { headers })).json())
    .toMatchObject({ preset: { thesisNote: thesis.thesisNote, isPublic: false } });
});

test("Arena rejects an otherwise valid lineup with a stale closing price", async ({ request }) => {
  const response = await request.post("/api/arena/lock", {
    headers: accountHeaders("owner"),
    data: {
      handle: "FixtureOwner",
      title: "Fixture portfolio",
      positions: ["AAPL", "MSFT", "NVDA"].map((ticker) => ({ ticker, weight: 1 })),
    },
  });
  expect(response.status()).toBe(422);
  expect(await response.json()).toEqual({ error: "No recent closing price for: MSFT." });
});


test("a retried thesis cannot overwrite a newer private revision", async ({ request }) => {
  const write = "/api/valuation-presets";
  const headers = accountHeaders("owner");
  const data = {
    ticker: "MSFT", lens: "fcf", revGrowth: 12, targetMargin: 20, exitMultiple: 18,
    thesisNote: "First public revision", isPublic: true, saveId: randomUUID(),
  };
  const first = await Promise.all(Array.from({ length: 2 }, () => request.put(write, { headers, data })));
  for (const response of first) {
    expect(response.ok(), await response.text()).toBe(true);
    expect((await response.json()).historyEntry.id).toContain(data.saveId);
  }
  const publicTheses = "/api/community-theses?ticker=MSFT";
  expect(await (await request.get(publicTheses)).json()).toEqual([
    expect.objectContaining({ thesisNote: data.thesisNote }),
  ]);

  const newer = { ...data, thesisNote: "Latest private revision", isPublic: false, saveId: randomUUID() };
  const updated = await request.put(write, { headers, data: newer });
  expect(updated.ok(), await updated.text()).toBe(true);
  const retried = await request.put(write, { headers, data });
  expect(retried.ok(), await retried.text()).toBe(true);
  expect(await retried.json()).toMatchObject({ preset: { thesisNote: newer.thesisNote, isPublic: false } });
  expect(await (await request.get(publicTheses)).json()).toEqual([]);

  const read = await request.get(`${write}?ticker=MSFT&history=1`, { headers });
  expect((await read.json()).history).toEqual([
    expect.objectContaining({ thesisNote: newer.thesisNote }),
    expect.objectContaining({ thesisNote: data.thesisNote }),
  ]);
});

test("a visibility-only save has a receipt even when it adds no journal entry", async ({ request }) => {
  const write = "/api/valuation-presets";
  const headers = accountHeaders("reader");
  const data = {
    ticker: "AAPL", lens: "fcf", revGrowth: 12, targetMargin: 20, exitMultiple: 18,
    thesisNote: "Visibility-only fixture", isPublic: false,
  };
  const publish = { ...data, isPublic: true, saveId: randomUUID() };
  for (const payload of [{ ...data, saveId: randomUUID() }, publish, { ...data, saveId: randomUUID() }, publish]) {
    const response = await request.put(write, { headers, data: payload });
    expect(response.ok(), await response.text()).toBe(true);
  }
  const read = await request.get(`${write}?ticker=AAPL&history=1`, { headers });
  expect(await read.json()).toMatchObject({
    preset: { isPublic: false },
    history: [expect.objectContaining({ thesisNote: data.thesisNote })],
  });
  expect(await (await request.get("/api/community-theses?ticker=AAPL")).json()).toEqual([]);
});

test("comparison history keeps fiscal order, skips TTM, and falls back when annuals are missing", async ({ request }) => {
  const response = await request.get("/api/compare-history?tickers=AUDP,NVDA,UNKNOWN,AUDP");
  expect(response.ok()).toBe(true);
  const { series } = await response.json();
  expect(series.map((item: { ticker: string }) => item.ticker)).toEqual(["AUDP", "NVDA"]);
  expect(series[0]).toMatchObject({
    points: [
      { fiscalYear: "FY24", revenue: 1000, trueFcfMargin: 17, sbcPctRevenue: 3, dilutedShares: 100 },
      { fiscalYear: "FY25", revenue: 2000, trueFcfMargin: 19, sbcPctRevenue: 3.5, dilutedShares: 105 },
    ],
  });
  expect(series[1].points).toHaveLength(5);
});

test("database comparisons use the latest five fiscal periods and the filed share corrections", async ({ request }) => {
  const response = await request.get("/api/compare-history?tickers=V");
  expect(response.ok()).toBe(true);
  const { series } = await response.json();
  expect(series).toMatchObject([{
    ticker: "V",
    points: [
      { fiscalYear: "FY22", dilutedShares: 2136 },
      { fiscalYear: "FY23", dilutedShares: 2085 },
      { fiscalYear: "FY24", dilutedShares: 2029 },
      { fiscalYear: "FY25", dilutedShares: 1966 },
      { fiscalYear: "FY26", dilutedShares: 1907 },
    ],
  }]);
});

test("profile and Arena reject overlong handles and preserve the existing public name", async ({ request }) => {
  const headers = accountHeaders("owner");
  const profile = "/api/account/profile";
  const before = await (await request.get(profile, { headers })).json();
  const data = { handle: "A".repeat(29), title: "Fixture portfolio" };
  for (const response of [
    await request.patch(profile, { headers, data }),
    await request.post("/api/arena/lock", { headers, data }),
  ]) {
    expect(response.status()).toBe(400);
    expect((await response.json()).error).toContain("2–28");
  }
  expect((await (await request.get(profile, { headers })).json()).user.handle).toBe(before.user.handle);
});

test("a rebalance preserves an omitted thesis and clears an explicitly deleted public thesis", async ({ db, request }) => {
  await db.query("UPDATE companies SET price_as_of = (now() AT TIME ZONE 'America/New_York')::date WHERE ticker = 'V'");
  const headers = accountHeaders("reader");
  const data = {
    handle: "FixtureReader", title: "Cash flow thesis",
    positions: ["NVDA", "AAPL", "V"].map(ticker => ({ ticker, weight: 1 })),
  };
  const write = (fields: { thesis?: string }) => request.post("/api/arena/lock", { headers, data: { ...data, ...fields } });
  const original = "Public thesis to remove";
  const published = await write({ thesis: original });
  expect(published.ok(), await published.text()).toBe(true);
  const { url } = await published.json();
  expect((await write({})).ok()).toBe(true);
  expect((await (await request.get("/api/arena/me", { headers })).json()).portfolio.thesis).toBe(original);
  expect((await write({ thesis: "" })).ok()).toBe(true);
  expect((await (await request.get("/api/arena/me", { headers })).json()).portfolio.thesis).toBe("");
  expect(await (await request.get(url)).text()).not.toContain(original);
});

test("a rebalance after a stock split banks no false loss", async ({ db, request }) => {
  await db.query("UPDATE companies SET price_as_of = (now() AT TIME ZONE 'America/New_York')::date WHERE ticker = 'V'");
  const headers = accountHeaders("reader");
  const write = () => request.post("/api/arena/lock", { headers, data: {
    handle: "FixtureReader", title: "Split portfolio",
    positions: ["NVDA", "AAPL", "V"].map(ticker => ({ ticker, weight: 1 })),
  } });
  try {
    const published = await write();
    expect(published.ok(), await published.text()).toBe(true);
    const { id, nav } = await published.json();
    // The entry predates a 10-for-1 split that the saved close already reflects.
    await db.query(`UPDATE arena_positions SET entry_price = entry_price * 10, share_basis_date = share_basis_date - 3
      WHERE portfolio_id = $1 AND ticker = 'NVDA'`, [id]);
    await db.query("INSERT INTO stock_splits SELECT ticker, price_as_of - 1, 10, 1 FROM companies WHERE ticker = 'NVDA'");
    const rebalanced = await write();
    expect(rebalanced.ok(), await rebalanced.text()).toBe(true);
    expect((await rebalanced.json()).nav).toBeCloseTo(nav, 3);
    const { rows } = await db.query(`SELECT entry_price = price AND share_basis_date = price_as_of AS current
      FROM arena_positions JOIN companies USING (ticker) WHERE portfolio_id = $1`, [id]);
    expect(rows).toEqual([{ current: true }, { current: true }, { current: true }]);

    await db.query("UPDATE stock_splits SET ex_date = ex_date + 2 WHERE ticker = 'NVDA'");
    const unsettled = await write();
    expect(unsettled.status()).toBe(422);
    expect(await unsettled.json()).toEqual({ error: "No recent closing price for: NVDA." });
  } finally {
    await db.query("DELETE FROM stock_splits WHERE ticker = 'NVDA'");
  }
});

test("Arena archive profiles and leaderboards agree on periods, holdings and final scores", async ({ db, page, request }) => {
  try {
    await db.query(`
      INSERT INTO arena_portfolios (id, handle, title, thesis, period_key, locked_at, final_return_pct)
      VALUES ('archive-old', 'ArchiveOwner', 'Older high return', '', '2021-01', '2021-01-01', 80),
             ('archive-recent', 'ArchiveOwner', 'Most recent finish', '', '2022-02', '2022-02-01', 9),
             ('archive-open', 'PendingOwner', 'Prior unscored result', '', '2021-01', '2021-01-01', NULL);
      INSERT INTO arena_positions (id, portfolio_id, ticker, weight_pct, entry_price)
      SELECT portfolio || ticker, portfolio, ticker, 100.0/3, 100
        FROM unnest(ARRAY['archive-old','archive-recent','archive-open']) portfolio
        CROSS JOIN unnest(ARRAY['AAPL','MSFT','NVDA']) ticker;
      INSERT INTO arena_portfolios (id, user_id, handle, title, thesis, period_key)
      VALUES ('invalidate-archive', 'owner', 'FixtureOwner', 'Temporary entry', '', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM'));
    `);
    await db.query(`INSERT INTO arena_portfolios (id, handle, title, thesis, period_key, locked_at)
      VALUES ('active-current', 'PendingOwner', 'Current monthly strategy', '', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM'), now()),
             ('pending-only', 'PendingOnly', 'Unsettled old portfolio', '', '2021-01', '2021-01-01');
      INSERT INTO arena_positions (id, portfolio_id, ticker, weight_pct, entry_price)
      SELECT portfolio || 'AAPL', portfolio, 'AAPL', 100, 100 FROM unnest(ARRAY['active-current','pending-only']) portfolio`);
    const withdraw = await request.delete("/api/account/profile?id=invalidate-archive", { headers: accountHeaders("owner") });
    expect(withdraw.ok(), await withdraw.text()).toBe(true);
    await page.goto("/u/PendingOwner");
    await expect(page.getByRole("link", { name: "View Active Portfolio" })).toHaveAttribute("href", "/arena/active-current");
    await expect(page.getByRole("link", { name: /Prior unscored result/ })).toContainText("(awaiting final score)");
    await page.goto("/u/PendingOnly");
    await expect(page.getByRole("link", { name: /View Portfolio Awaiting Final Score/ })).toHaveAttribute("href", "/arena/pending-only");
    await page.goto("/u/ArchiveOwner");
    await expect(page.getByRole("link", { name: "View Archived Portfolio" })).toHaveAttribute("href", "/arena/archive-recent");
    const summary = page.locator("section").filter({ has: page.getByRole("heading", { name: "Most recent finish" }) });
    await expect(summary).toContainText("Archived Portfolio (2022-02)");
    const allocations = await summary.locator('a[href^="/t/"]').allTextContents();
    expect(allocations.map(text => Number(text.match(/(\d+)%/)?.[1])).sort()).toEqual([33, 33, 34]);

    await page.goto("/arena");
    await page.getByRole("button", { name: /^Feb 2022/ }).click();
    await expect(page.getByRole("button", { name: "Feb 2022", exact: true })).toBeVisible();
    await expect(page.locator('a[href="/arena/archive-recent"]').getByText("Winner", { exact: true })).toBeVisible();
    await expect(page.getByText("Prior unscored result")).toHaveCount(0);
    await page.getByRole("button", { name: "Yearly", exact: true }).click();
    await page.getByRole("button", { name: /^2022/ }).click();
    await expect(page.getByText("Most recent finish")).toBeVisible();
    await expect(page.getByText("Prior unscored result")).toHaveCount(0);
    await page.getByRole("button", { name: "All-Time", exact: true }).click();
    await expect(page.getByText("Most recent finish")).toBeVisible();
    await expect(page.getByText("Older high return")).toHaveCount(0);
    await expect(page.locator('a[href="/arena/archive-recent"]')).toContainText("+4.0% vs SPY");
  } finally {
    await db.query("DELETE FROM arena_portfolios WHERE id IN ('archive-old','archive-recent','archive-open','invalidate-archive','active-current','pending-only')");
  }
});
