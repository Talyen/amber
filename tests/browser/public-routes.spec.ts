import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";

test("ticker signals can find older bundled filings and open their permalinks", async ({ request }) => {
  const response = await request.get("/api/public/signals?ticker=BR&type=diffs&limit=2");
  expect(response.ok()).toBe(true);
  const { filing_diffs: diffs } = await response.json();
  expect(diffs).toEqual(expect.arrayContaining([expect.objectContaining({ ticker: "BR", id: "br-xbrl-sbc" })]));
  const permalink = await request.get(new URL(diffs[0].url).pathname);
  expect(permalink.status()).toBe(200);
  expect(await permalink.text()).toContain(diffs[0].headline);
  expect((await request.get("/filings/unknown-%25-filing")).status()).toBe(404);
});

test("public company formats are cache-safe and bank cash-flow metrics are unavailable", async ({ request }) => {
  const path = "/api/public/t/JPM";
  const json = await request.get(path, { headers: { Accept: "application/json" } });
  expect(json.ok()).toBe(true);
  expect(json.headers().vary?.toLowerCase().split(/,\s*/)).toContain("accept");
  expect(await json.json()).toMatchObject({
    ticker: "JPM",
    metrics: {
      reported_fcf_m: null,
      true_fcf_m: null,
      true_fcf_margin_pct: null,
      implied_10y_revenue_cagr_pct: null,
    },
  });

  const markdown = await request.get(path, { headers: { Accept: "application/json;q=0.5, text/markdown" } });
  expect(markdown.headers()["content-type"]).toContain("text/markdown");
  expect(markdown.headers().vary?.toLowerCase().split(/,\s*/)).toContain("accept");
  expect(await markdown.text()).toContain("| **True FCF (FCF − SBC)** | N/A (Sector-native lens) |");

  const excluded = await request.get(path, { headers: { Accept: "text/markdown;q=0" } });
  expect(excluded.headers()["content-type"]).toContain("application/json");
  const explicit = await request.get(`${path}?format=json`, { headers: { Accept: "text/markdown" } });
  expect(explicit.headers()["content-type"]).toContain("application/json");

  const tickerPage = "/t/NVDA";
  const html = { headers: { Accept: "text/html, text/markdown;q=0" } };
  const initialHtml = await request.get(tickerPage, html);
  expect(initialHtml.headers()["content-type"]).toContain("text/html");
  const alternate = initialHtml.headers().link?.match(/<([^>]+)>; rel="alternate"; type="text\/markdown"/)?.[1];
  expect(alternate).toBe("/api/public/t/NVDA?format=markdown");
  const textPage = await request.get(alternate!);
  expect(textPage.headers()["content-type"]).toContain("text/markdown");
  expect(textPage.headers().vary?.toLowerCase().split(/,\s*/)).toContain("accept");
  const htmlAgain = await request.get(tickerPage, { headers: { Accept: "text/markdown" } });
  expect(htmlAgain.headers()["content-type"]).toContain("text/html");
});

test("JPM offers annual and quarterly SBC ledgers without a cash flow chart or export", async ({ page }) => {
  await page.goto("/t/JPM/sbc");
  await expect(page).toHaveTitle(/Stock-Based Compensation \(\d{4}\), Dilution/);
  await expect(page.locator('meta[name="description"]')).not.toHaveAttribute("content", /True FCF/);
  await expect(page.getByText("True FCF is unavailable for JPM.", { exact: false })).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "SBC", exact: true })).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "True FCF", exact: true })).toHaveCount(0);

  await page.getByRole("button", { name: /^Quarterly/ }).click();
  const ledger = page.getByRole("region", { name: /JPM Quarterly SBC ledger/ });
  await expect(ledger.getByRole("rowheader").first()).toHaveText(/Q[1-4]/);
  await expect(ledger.getByRole("columnheader", { name: "True FCF" })).toHaveCount(0);
  await page.getByRole("button", { name: "Annual", exact: true }).click();
  await expect(page.getByRole("region", { name: /JPM Annual SBC ledger/ })).toBeVisible();
  await page.getByRole("button", { name: "More actions", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: /Copy page link/ })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /Download PNG card/ })).toHaveCount(0);
});

test("bank embeds explain unavailable charts", async ({ page }) => {
  for (const [chart, heading] of [["true-fcf", "True FCF"], ["reverse-dcf", "Reverse DCF"], ["sankey", "Revenue Sankey"]]) {
    await page.goto(`/embed/JPM?chart=${chart}`);
    await expect(page.getByText(`${heading} is unavailable for JPM`, { exact: false })).toBeVisible();
  }

});

test("REST and MCP reject invalid screener filters", async ({ request }) => {
  for (const [query, args] of [
    ["lens=cash-machins", { lens: "cash-machins" }],
    ["minTrueFcfMargin=invalid", { minTrueFcfMargin: "invalid" }],
    ["limit=3.5", { limit: 3.5 }],
  ]) {
    const rest = await request.get(`/api/public/screener?${query}`);
    expect(rest.status()).toBe(400);
    const { error } = await rest.json();
    const mcp = await request.post("/api/mcp", { data: {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "amber_screen_companies", arguments: args },
    } });
    expect(await mcp.json()).toMatchObject({ error: { code: -32602, message: error } });
  }
  const valid = await request.get("/api/public/screener?lens=cash-machines&limit=1");
  expect(valid.ok()).toBe(true);
  expect(await valid.json()).toMatchObject({ returned: 1 });
});

test("five-company comparison links display and share all five tickers", async ({ page, request }) => {
  const path = "/compare/NVDA-vs-MSFT-vs-AAPL-vs-GOOGL-vs-META";
  const comparison = await page.goto(path);
  expect(comparison?.status()).toBe(200);
  const table = page.getByRole("region", { name: "Side-by-side financial comparison table" }).getByRole("table");
  for (const ticker of ["NVDA", "MSFT", "AAPL", "GOOGL", "META"]) await expect(table).toContainText(ticker);

  const image = await request.get(`${path}/opengraph-image`);
  expect(image.ok()).toBe(true);
  expect(image.headers()["content-type"]).toContain("image/png");
  expect((await image.body()).length).toBeGreaterThan(1000);
});

test("popular comparisons link to the canonical pair and reversed links retain their query", async ({ page, request }) => {
  await page.goto("/compare");
  const pair = page.getByRole("link", { name: "AAPL vs. MSFT" });
  await expect(pair).toHaveAttribute("href", "/compare/AAPL-vs-MSFT");

  const redirect = await request.get("/compare/MSFT-vs-AAPL?t=AAPL,MSFT&tag=one&tag=two", { maxRedirects: 0 });
  expect(redirect.status()).toBe(308);
  const destination = new URL(redirect.headers().location, "https://amberstocks.com");
  expect(destination.pathname).toBe("/compare/AAPL-vs-MSFT");
  expect(destination.searchParams.get("t")).toBe("AAPL,MSFT");
  expect(destination.searchParams.getAll("tag")).toEqual(["one", "two"]);
  expect((await request.get("/compare/ZZZZ-vs-AAPL", { maxRedirects: 0 })).status()).toBe(404);

  await pair.click();
  await expect(page).toHaveURL(/\/compare\/AAPL-vs-MSFT$/);
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", /\/compare\/AAPL-vs-MSFT$/);
});

test("MCP uses an empty notification response and refuses an unsupported SSE stream", async ({ request }) => {
  const path = "/api/mcp";
  const headers = { Accept: "application/json, text/event-stream" };
  const notification = { jsonrpc: "2.0", method: "notifications/initialized" };
  const options = { headers, data: { jsonrpc: "2.0", method: "initialize", id: 1 } };
  const initialize = await request.post(path, options);
  expect(await initialize.json()).toMatchObject({
    id: 1,
    result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
  });
  const accepted = await request.post(path, { headers, data: notification });
  expect(accepted.status()).toBe(202);
  expect(await accepted.text()).toBe("");
  const nullIdNotification = await request.post(path, {
    headers,
    data: { ...notification, id: null },
  });
  expect(nullIdNotification.status()).toBe(202);
  expect(await nullIdNotification.text()).toBe("");

  const stream = await request.get(path, { headers: { Accept: "text/event-stream" } });
  expect(stream.status()).toBe(405);
  expect((await request.get(path, { headers: { Accept: "application/json" } })).ok()).toBe(true);

  const list = await request.post(path, { headers, data: [notification, { jsonrpc: "2.0", method: "tools/list", id: 2 }] });
  expect(await list.json()).toEqual([expect.objectContaining({
    id: 2,
    result: { tools: expect.arrayContaining([expect.objectContaining({ name: "amber_get_recent_signals" })]) },
  })]);
  const discovery = await request.post(path, {
    headers,
    data: [
      { jsonrpc: "2.0", method: "resources/list", id: 3 },
      { jsonrpc: "2.0", method: "resources/templates/list", id: 4 },
      { jsonrpc: "2.0", method: "prompts/list", id: 5 },
    ],
  });
  expect(await discovery.json()).toEqual([
    expect.objectContaining({ id: 3, result: { resources: [] } }),
    expect.objectContaining({ id: 4, result: { resourceTemplates: [] } }),
    expect.objectContaining({ id: 5, result: { prompts: [] } }),
  ]);
  expect((await request.post(path, { ...options, headers: { ...headers, Origin: "https://other.example" } })).status())
    .toBe(403);
});

test("a valuation refresh reaches every prebuilt company page", () => {
  const tags = (page: string) => JSON.parse(readFileSync(`.next/server/app/t/${page}.meta`, "utf8")).headers["x-next-cache-tags"].split(",");
  for (const ticker of ["AAPL", "JPM", "V"]) expect(tags(ticker)).toContain("valuation-snapshot");
});

test("the home page offers Sunday Signal signup", async ({ page }) => {
  await page.goto("/");
  const signup = page.getByRole("region", { name: "Subscribe to SEC signals" });
  await expect(signup.getByRole("textbox", { name: "Email address" })).toBeVisible();
  await page.route("**/api/digest-subscribe", route => route.fulfill({ status: 202, json: { message: "Check your inbox." } }));
  const counted = page.waitForRequest(request => request.url().endsWith("/api/distribution"));
  await signup.getByRole("textbox", { name: "Email address" }).fill("reader@example.test");
  await signup.getByRole("button", { name: "Subscribe", exact: true }).click();
  expect((await counted).postDataJSON()).toEqual({ route: "home", source: "direct", event: "digest_request" });
});

test("the feed offers RSS and Sunday Signal signup", async ({ page, request }) => {
  await page.goto("/feed");
  await expect(page.getByRole("link", { name: "Subscribe via RSS", exact: true })).toHaveAttribute("href", "/feed.xml");
  await expect(page.getByRole("textbox", { name: "Email address" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Subscribe", exact: true })).toBeVisible();
  if (!process.env.AMBER_TEST_POSTGRES_URL) {
    const signup = await request.post("/api/digest-subscribe", {
      headers: { Origin: new URL(page.url()).origin },
      data: { email: "fixture@example.test" },
    });
    expect(signup.status()).toBe(503);
    expect(await signup.json()).toMatchObject({ rssUrl: "/feed.xml" });
  }
  const feed = await request.get("/feed.xml");
  expect(feed.headers()["content-type"]).toContain("application/rss+xml");
});

test("the insider trades page totals agree with shares and price", async ({ page }) => {
  await page.goto("/t/MSFT/insiders");
  const rows = page.locator("tbody tr");
  await expect(rows.first()).toBeVisible();
  const number = (text: string) => Number(text.replace(/[$,KMB]/g, ""));
  const unit = (text: string) => ({ K: 1e3, M: 1e6, B: 1e9 })[text.at(-1)!] ?? 1;
  for (const row of await rows.all()) {
    const [shares, price, total] = (await row.locator("td").allInnerTexts()).slice(-3);
    // Displayed totals round to the last digit shown.
    const rounding = unit(total) * (total.includes(".") ? 0.05 : 0.5);
    expect(Math.abs(number(shares) * number(price) - number(total) * unit(total))).toBeLessThanOrEqual(rounding * 1.05);
  }
});

test.describe("database-backed public data", () => {
  test.skip(!process.env.AMBER_TEST_POSTGRES_URL, "Requires disposable local Postgres.");

  test("public signals, screener lenses, and MCP use the same buy and filing data", async ({ request }) => {
    const buyers = await request.get("/api/public/screener?lens=insider-buys");
    expect(await buyers.json()).toMatchObject({ total_matches: 1, companies: [{ ticker: "MSFT" }] });
    const events = await request.get("/api/public/screener?lens=material-events");
    expect(await events.json()).toMatchObject({ total_matches: 1, companies: [{ ticker: "AAPL" }] });

    const signals = await request.get("/api/public/signals?ticker=MSFT&type=insiders&limit=1");
    expect(await signals.json()).toMatchObject({ filing_diffs: [], insider_buys: [{ id: "msft-buy", ticker: "MSFT" }] });
    const fractional = await request.get("/api/public/signals?ticker=MSFT&type=insiders&limit=1.5");
    expect(fractional.status()).toBe(400);
    // Thirty later sales must not push the only purchase out of the results.
    const olderBuy = await request.get("/api/public/signals?ticker=V&type=insiders");
    expect(await olderBuy.json()).toMatchObject({ insider_buys: [{ id: "v-buy", ticker: "V" }] });

    for (const [name, args, expected] of [
      ["amber_screen_companies", { lens: "insider-buys" }, { companies: [{ ticker: "MSFT" }] }],
      ["amber_get_recent_signals", { ticker: "MSFT", type: "insiders", limit: 1 }, { insider_buys: [{ ticker: "MSFT" }] }],
    ] as const) {
      const tool = await request.post("/api/mcp", {
        headers: { Accept: "application/json, text/event-stream" },
        data: { jsonrpc: "2.0", id: name, method: "tools/call", params: { name, arguments: args } },
      });
      const { result } = await tool.json();
      expect(JSON.parse(result.content[0].text)).toMatchObject(expected);
    }
  });

  test("company JSON and Markdown include the closing quote's date", async ({ request }) => {
    const path = "/api/public/t/AUDP";
    const json = await request.get(path);
    expect(await json.json()).toMatchObject({ price_usd: 100, price_as_of: "2026-01-15" });
    const markdown = await request.get(`${path}?format=markdown`);
    expect(await markdown.text()).toContain("$100.00 (close 2026-01-15)");
  });
});

async function chartShareLinks(page: Page) {
  await page.getByRole("button", { name: "Embed or share chart" }).click();
  const snippets = page.getByRole("dialog", { name: "Embed chart options" }).locator("pre");
  await expect(snippets).toHaveCount(2);
  const [html, markdown] = await snippets.allTextContents();
  const embed = new URL(html.match(/src="([^"]+)"/)![1].replaceAll("&amp;", "&"));
  const shared = new URL(markdown.match(/\]\(([^)]+)\)$/)![1]);
  expect(embed.pathname).toBe("/embed/NVDA");
  expect(shared.pathname).toMatch(/^\/t\/NVDA(?:\/|$)/);
  return [embed, shared];
}

test("the shared True FCF chart opens at the selected quarterly cadence", async ({ page }) => {
  await page.goto("/embed/NVDA?chart=true-fcf");
  await page.getByRole("button", { name: /^Quarterly \(\d+Q\)/ }).click();
  const label = page.getByText("Quarterly Momentum", { exact: true });
  await expect(label).toBeVisible();
  for (const url of await chartShareLinks(page)) {
    await page.goto(url.pathname + url.search);
    await expect(label).toBeVisible();
  }
  await page.getByRole("button", { name: "Annual", exact: true }).first().click();
  await expect(label).toHaveCount(0);
});

test("the shared Reverse DCF chart restores all four adjusted assumptions", async ({ page }) => {
  await page.goto("/embed/NVDA?chart=reverse-dcf");
  await expect(page.getByRole("heading", { name: "Implied 10Y CAGR Sensitivity Matrix" })).toBeVisible();
  const assumptions = new Map<string, string>();
  for (const name of ["Discount Rate (WACC)", "Terminal Multiple (EV / True FCF)",
    "Year-10 Reported FCF Margin", "Long-Term SBC Drag (% Revenue)"]) {
    const slider = page.getByRole("slider", { name });
    await slider.press("Home");
    assumptions.set(name, await slider.inputValue());
  }
  for (const url of await chartShareLinks(page)) {
    await page.goto(url.pathname + url.search);
    for (const [name, value] of assumptions) await expect(page.getByRole("slider", { name })).toHaveValue(value);
  }
});

test("stock search previews reflect valuation coverage and describe comparison charts", async ({ page }) => {
  const description = page.locator('meta[name="description"]');
  await page.goto("/t/AAPL");
  await expect(page).toHaveTitle(/\(AAPL\) Stock Analysis & Fair Value/);
  await expect(description).toHaveAttribute("content", /fair value estimate/);

  await page.goto("/t/JPM");
  await expect(page).toHaveTitle(/\(JPM\) Stock Analysis & SEC Filings/);
  await expect(description).toHaveAttribute("content", /estimate is unavailable/);

  await page.goto("/compare/AAPL-vs-MSFT");
  await expect(page).toHaveTitle(/AAPL vs. MSFT Stock Comparison/);
  await expect(description).toHaveAttribute("content", /Apple.*Microsoft.*revenue and share counts/i);
});
