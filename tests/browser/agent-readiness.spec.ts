import { createHash } from "node:crypto";
import { expect, test } from "@playwright/test";

const markdown = { Accept: "text/markdown" };
const html = { Accept: "text/html" };

test("the homepage negotiates Markdown without changing the browser document", async ({ request }) => {
  for (const [accept, type] of [
    [markdown, "text/markdown"],
    [html, "text/html"],
    [{ Accept: "text/markdown;q=0, text/html;q=0.5" }, "text/html"],
    [{ Accept: "text/markdown;q=0.2, text/html;q=0.8" }, "text/html"],
    [{ Accept: "text/markdown;q=0.8, text/html;q=0.2" }, "text/markdown"],
    [{ Accept: "*/*" }, "text/html"],
  ] as const) {
    const result = await request.get("/", { headers: accept });
    expect(result.status()).toBe(200);
    expect(result.headers()["content-type"]).toContain(type);
    const body = await result.text();
    if (type === "text/markdown") {
      expect(result.headers().vary?.toLowerCase().split(/,\s*/)).toContain("accept");
      expect(result.headers()["cache-control"]).toContain("no-store");
      expect(body).toMatch(/^# Amber Stock Screener/);
      expect(body).toContain("/developers)");
    } else {
      expect(body).toMatch(/<!DOCTYPE html>/i);
    }
  }

  const head = await request.head("/", { headers: markdown });
  expect(head.headers()["content-type"]).toContain("text/markdown");
  expect(await head.text()).toBe("");
});

test("unmatched document routes keep a 404 and link to recovery in Markdown", async ({ request }) => {
  for (const path of ["/__ora-404-probe-amber", "/docs/unknown-agent-page", "/nested/missing"]) {
    for (const headers of [markdown, html]) {
      const result = await request.get(path, { headers });
      expect(result.status()).toBe(404);
      expect(result.headers()["content-type"]).toContain(headers.Accept);
      if (headers === markdown) {
        expect(result.headers().vary?.toLowerCase().split(/,\s*/)).toContain("accept");
        expect(await result.text()).toMatch(/Page not found[\s\S]+\/sitemap\.xml[\s\S]+\/llms\.txt/);
      }
    }
  }
  expect((await request.get("/docs", { headers: markdown })).status()).toBe(200);
  expect((await request.get("/t/NVDA", { headers: markdown })).status()).toBe(200);
});

test.describe("server-rendered discovery", () => {
  test.use({ javaScriptEnabled: false });

  test("the homepage and trust pages have crawlable content and metadata", async ({ page, request }) => {
    const response = await request.get("/", { headers: html });
    const source = (await response.text()).replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
    const text = source.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    expect(text.length / source.length).toBeGreaterThanOrEqual(0.05);

    await page.goto("/");
    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { level: 1 })).toHaveCount(1);
    const levels = await main.getByRole("heading").evaluateAll((headings) => headings.map((heading) => Number(heading.tagName.slice(1))));
    expect(levels.every((level, index) => index === 0 || level <= levels[index - 1] + 1)).toBe(true);
    await expect(main.getByRole("link", { name: "About", exact: true })).toHaveAttribute("href", "/about");
    await expect(main.getByRole("link", { name: "API Docs", exact: true })).toHaveAttribute("href", "/docs");
    await expect(main.getByRole("link", { name: "MCP", exact: true })).toHaveAttribute("href", "/mcp");
    await expect(main.getByRole("link", { name: "Developers", exact: true })).toHaveAttribute("href", "/developers");
    await expect(main.getByRole("link", { name: "GitHub", exact: true })).toHaveAttribute("href", "https://github.com/Talyen/amber");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await expect(page.locator("link[rel=canonical]")).toHaveAttribute("href", /^https?:\/\/[^/]+\/?$/);
    await expect(page.locator("meta[property='og:image']")).toHaveAttribute("content", /opengraph-image/);
    await expect(page.locator("meta[property='og:type']")).toHaveAttribute("content", "website");
    await expect(page.locator("meta[name=keywords]")).toHaveAttribute("content", /stock screener/);
    const jsonLd = JSON.parse(await page.locator("script[type='application/ld+json']").first().textContent() ?? "{}");
    expect(jsonLd["@context"]).toBe("https://schema.org");
    const nodes = jsonLd["@graph"];
    expect(nodes).toContainEqual(expect.objectContaining({
      "@type": "Organization", contactPoint: expect.objectContaining({ email: "research@amberstocks.com" }),
    }));

    for (const path of ["/about", "/contact", "/privacy", "/docs", "/developers", "/mcp"]) {
      expect((await page.goto(path))?.status()).toBe(200);
      await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toBeVisible();
      expect((await page.getByRole("main").innerText()).length).toBeGreaterThanOrEqual(500);
      await expect(page.locator("link[rel=canonical]")).toHaveAttribute("href", new RegExp(`${path}$`));
    }
  });
});

test("agent instructions, crawl discovery and REST contracts agree with real responses", async ({ request }) => {
  const llms = await request.get("/llms.txt");
  expect(llms.headers()["content-type"]).toContain("text/markdown");
  const index = await llms.text();
  expect(index).toMatch(/^# Amber\n\n> [^\n]+\n/);
  expect(index).toContain("## When to use Amber");
  for (const path of ["/developers", "/docs", "/mcp", "/api/mcp", "/openapi.json", "/api/v1/t/NVDA", "/api/v1/screener", "/api/v1/signals"]) {
    expect(index).toContain(path);
  }

  const robots = await (await request.get("/robots.txt")).text();
  expect(robots).toMatch(/Allow: \/api\/v1\//);
  expect(robots).toMatch(/Disallow: \/api\//);
  const sitemap = await (await request.get("/sitemap.xml")).text();
  for (const path of ["/developers", "/mcp", "/docs", "/about", "/contact", "/privacy"]) {
    expect(sitemap).toContain(`${path}</loc>`);
  }
  // Crawlers request this path directly, without reading the page's icon links.
  const favicon = await request.get("/favicon.ico");
  expect(favicon.status()).toBe(200);
  expect(favicon.headers()["content-type"]).toContain("image/x-icon");
  const mcp = await request.get("/api/mcp");
  expect(await mcp.json()).toMatchObject({ transport: "streamable-http", tools: expect.any(Array) });

  const mcpDiscover = await request.post("/api/mcp", {
    data: { jsonrpc: "2.0", id: "discover-1", method: "server/discover" },
  });
  expect(mcpDiscover.ok()).toBeTruthy();
  expect(await mcpDiscover.json()).toMatchObject({
    jsonrpc: "2.0",
    id: "discover-1",
    result: {
      resultType: "complete",
      supportedVersions: ["2025-03-26"],
      capabilities: { tools: {} },
      _meta: {
        "io.modelcontextprotocol/serverInfo": {
          name: "amber-finance",
          version: "1.1.0",
        },
      },
      cacheScope: "public",
    },
  });

  const serverCard = await request.get("/.well-known/mcp/server-card.json");
  expect(serverCard.status()).toBe(200);
  expect(await serverCard.json()).toMatchObject({
    protocolVersion: "2025-03-26",
    serverInfo: { name: "com.amberstocks/amber-finance", version: "1.1.0" },
    transport: { type: "streamable-http", endpoint: "https://amberstocks.com/api/mcp" },
    authentication: { required: false },
    tools: expect.arrayContaining([expect.objectContaining({ name: "amber_get_company" })]),
  });

  const apiCatalog = await request.get("/.well-known/api-catalog");
  expect(apiCatalog.status()).toBe(200);
  expect(apiCatalog.headers()["content-type"]).toContain("application/linkset+json");
  expect(await apiCatalog.json()).toMatchObject({
    linkset: expect.arrayContaining([
      expect.objectContaining({ anchor: "https://amberstocks.com/api/v1" }),
      expect.objectContaining({ anchor: "https://amberstocks.com/api/mcp" }),
    ]),
  });

  const skillsIndexRes = await request.get("/.well-known/agent-skills/index.json");
  expect(skillsIndexRes.status()).toBe(200);
  const skillsIndex = await skillsIndexRes.json();
  expect(skillsIndex).toMatchObject({
    $schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
    skills: [expect.objectContaining({ name: "amber-finance", type: "skill-md", url: "/.well-known/agent-skills/amber-finance/SKILL.md" })],
  });
  const skillMdRes = await request.get(skillsIndex.skills[0].url);
  expect(skillMdRes.status()).toBe(200);
  expect(skillMdRes.headers()["content-type"]).toContain("text/markdown");
  const skillBytes = await skillMdRes.body();
  expect(`sha256:${createHash("sha256").update(skillBytes).digest("hex")}`).toBe(skillsIndex.skills[0].digest);
  expect(skillBytes.toString("utf8")).toContain("/api/v1/t/NVDA");

  const specResponse = await request.get("/openapi.json");
  expect(specResponse.status()).toBe(200);
  const spec = await specResponse.json();
  expect(spec.openapi).toBe("3.1.0");
  expect(spec.security).toEqual([]);
  expect(spec.info.description).toMatch(/Deprecation.*Sunset.*90 days/);
  const routes = [
    ["/api/v1/t/{ticker}", "/api/v1/t/NVDA", "CompanyFundamentalsResponse"],
    ["/api/v1/screener", "/api/v1/screener?limit=1", "ScreenerResponse"],
    ["/api/v1/signals", "/api/v1/signals?limit=1", "SignalsResponse"],
    ["/api/v1/sectors", "/api/v1/sectors", "SectorListResponse"],
    ["/api/v1/lenses", "/api/v1/lenses", "LensListResponse"],
    ["/api/v1/lenses/{lens}", "/api/v1/lenses/buyback-cannibals?limit=5", "LensResponse"],
    ["/api/v1/sectors/{sector}", "/api/v1/sectors/semiconductors?ticker=NVDA", "SectorBenchmarkResponse"],
  ] as const;
  for (const [template, path, schemaName] of routes) {
    const replies = spec.paths[template].get.responses;
    expect(replies["200"].content["application/json"].schema.$ref).toBe(`#/components/schemas/${schemaName}`);
    for (const [status, reply] of Object.entries<{ content: { "application/json": { schema: { $ref: string } } } }>(replies)) {
      if (Number(status) >= 400) {
        expect(reply.content["application/json"].schema.$ref).toBe("#/components/schemas/ErrorResponse");
      }
    }

    const result = await request.get(path);
    expect(result.status()).toBe(200);
    expect(result.headers()["x-api-version"]).toBe("1.0");
    expect(result.headers()["ratelimit-policy"]).toBe("public-api;q=120;w=60");
    expect(result.headers()["ratelimit"]).toMatch(/^public-api;r=\d+;t=\d+$/);
    expect(result.headers()["cache-control"]).toContain("no-store");
    const payload = await result.json();
    const schema = spec.components.schemas[schemaName];
    expect(Object.keys(payload)).toEqual(expect.arrayContaining(schema.required));
    for (const key of Object.keys(payload)) expect(schema.properties).toHaveProperty(key);
    if (schemaName === "CompanyFundamentalsResponse") {
      expect(payload.operatingValuation).toMatchObject({ ticker: "NVDA", status: "valued" });
      expect(payload.operatingValuation.targets.find((target: { years: number }) => target.years === 5))
        .toMatchObject({ futureUsdPerShare: expect.any(Number), currentEquivalentUsdPerShare: expect.any(Number) });
    }
    const legacy = await request.get(path.replace("/api/v1/", "/api/public/"));
    expect(await legacy.json()).toEqual(payload);
  }
  const company = await request.get("/api/v1/t/NVDA", { headers: markdown });
  expect(company.headers()["content-type"]).toContain("text/markdown");
  expect(await company.text()).toContain("NVDA");
});

test("Reverse DCF Studio matches the baseline assumptions from REST and MCP", async ({ request, page }) => {
  const companyPath = "/api/v1/t/NVDA";
  const response = await request.get(companyPath);
  expect(response.ok()).toBeTruthy();
  const { metrics } = await response.json();
  const baseline = metrics.reverse_dcf;
  expect(baseline.status).toBe("solved");
  const markdownResponse = await request.get(companyPath, { headers: markdown });
  const text = await markdownResponse.text();
  const mcp = await request.post("/api/mcp", { data: {
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "amber_get_company", arguments: { ticker: "NVDA" } },
  } });
  expect(mcp.ok()).toBeTruthy();
  expect((await mcp.json()).result.content[0].text).toBe(text);
  expect(text).toContain(`${baseline.year_10_true_fcf_margin_pct.toFixed(1)}% year-10 True FCF margin`);

  const mcpFlexible = await request.post("/api/mcp", { data: {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "amber_compare_companies", arguments: { tickers: "NASDAQ:NVDA vs $MSFT" } },
  } });
  expect(mcpFlexible.ok()).toBeTruthy();
  const mcpFlexiblePayload = JSON.parse((await mcpFlexible.json()).result.content[0].text);
  expect(mcpFlexiblePayload.companies.map((c: { ticker: string }) => c.ticker)).toEqual(["NVDA", "MSFT"]);

  await page.goto("/t/NVDA/valuation?model=reverse");
  await expect(page.getByRole("slider", { name: "Discount Rate (WACC)" })).toHaveValue(String(baseline.wacc_pct));
  await expect(page.getByRole("slider", { name: "Terminal Multiple (EV / True FCF)" }))
    .toHaveValue(String(baseline.terminal_ev_to_true_fcf));
  await expect(page.getByRole("slider", { name: "Year-10 Reported FCF Margin" }))
    .toHaveValue(String(baseline.year_10_reported_fcf_margin_pct));
  await expect(page.getByRole("slider", { name: "Long-Term SBC Drag (% Revenue)" })).toHaveValue(String(baseline.sbc_drag_pct));

  await page.getByRole("button", { name: "Custom Scenario", exact: true }).click();
  await expect(page.getByText("Enterprise IRR / yr", { exact: true })).toBeVisible();
});

test("REST request errors stay JSON even when an agent asks for Markdown", async ({ request }) => {
  for (const [path, status, code] of [
    ["/api", 404, "endpoint_not_found"],
    ["/api/v1/no-endpoint", 404, "endpoint_not_found"],
    ["/api/v1/t/DOES-NOT-EXIST", 404, "ticker_not_found"],
    ["/api/v1/screener?limit=0", 400, "invalid_screener_filter"],
    ["/api/v1/signals?type=unknown", 400, "invalid_signal_query"],
  ] as const) {
    const response = await request.get(path, { headers: markdown });
    expect(response.status()).toBe(status);
    expect(response.headers()["content-type"]).toContain("application/json");
    expect(await response.json()).toMatchObject({ code, message: expect.any(String), resolution: expect.any(String) });
  }
  const unsupported = await request.get("/api/v1/signals", { headers: { "X-API-Version": "9" } });
  expect(unsupported.status()).toBe(400);
  expect(await unsupported.json()).toMatchObject({ code: "unsupported_api_version" });
  const method = await request.post("/api/v1/screener");
  expect(method.status()).toBe(405);
  expect(method.headers().allow).toBe("GET, HEAD, OPTIONS");
  expect(await method.json()).toMatchObject({ code: "method_not_allowed" });
  const preflight = await request.fetch("/api/v1/screener", { method: "OPTIONS" });
  expect(preflight.status()).toBe(204);
  expect(preflight.headers()["access-control-allow-headers"]).toBe("X-API-Version");
});

test("REST routes share the same per-client quota and return a retryable 429", async ({ request }, testInfo) => {
  test.skip(!process.env.AMBER_TEST_POSTGRES_URL, "Requires the fixture server with Vercel request headers.");
  // Public quotas are in memory. Exercise a dedicated fixture client through
  // the real routes and restart the count if the minute rolls over.
  for (let attempt = 0; attempt < 2; attempt++) {
    const headers = { "x-vercel-forwarded-for": `192.0.2.${42 + testInfo.retry * 2 + attempt}` };
    const first = await request.get("/api/public/screener?limit=1", { headers });
    expect(first.status()).toBe(200);
    const remaining = Number(first.headers()["ratelimit-remaining"]);
    expect(remaining).toBeGreaterThan(0);
    expect(remaining).toBeLessThan(120);
    // Spend the middle of the quota in small batches, keeping the boundary requests sequential.
    for (let left = remaining - 1; left > 0; left -= 8) {
      const batch = await Promise.all(Array.from({ length: Math.min(8, left) }, () =>
        request.get("/api/public/screener?limit=invalid", { headers })));
      for (const response of batch) expect(response.status()).toBe(400);
    }
    const last = await request.get("/api/public/screener?limit=1", { headers });
    expect(last.status()).toBe(200);
    if (last.headers()["ratelimit-remaining"] !== "0") continue;
    const result = await request.get("/api/v1/signals?limit=1", { headers });
    if (result.status() === 200) continue;
    expect(result.status()).toBe(429);
    expect(result.headers()["retry-after"]).toBe(result.headers()["ratelimit-reset"]);
    expect(Number(result.headers()["retry-after"])).toBeGreaterThan(0);
    expect(await result.json()).toMatchObject({ code: "rate_limit_exceeded", resolution: expect.stringContaining("Retry-After") });
    return;
  }
  throw new Error("REST routes did not share the expected request window");
});

test("sector benchmarks agree across the page, REST, Markdown and MCP", async ({ request }) => {
  const page = await request.get("/sectors/semiconductors");
  expect(page.headers()["link"]).toContain('</api/public/sectors/semiconductors?format=markdown>; rel="alternate"; type="text/markdown"');
  const json = await (await request.get("/api/v1/sectors/semiconductors?ticker=NVDA")).json();
  expect(json.members.map((member: { ticker: string }) => member.ticker)).toContain("NVDA");
  expect(json.company_vs_median.ticker).toBe("NVDA");

  const sectorPage = await page.text();
  expect(sectorPage).toContain(`${json.median_sbc_pct_revenue.toFixed(1)}%`);
  const text = await (await request.get("/api/v1/sectors/semiconductors?ticker=NVDA", { headers: markdown })).text();
  expect(text).toContain("# Semiconductors sector benchmarks");

  const tool = await request.post("/api/mcp", {
    headers: { Accept: "application/json, text/event-stream" },
    data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "amber_get_sector_benchmarks", arguments: { ticker: "NVDA" } } },
  });
  expect((await tool.json()).result.content[0].text).toBe(text);

  expect((await request.get("/api/v1/sectors/semiconductors?ticker=JPM")).status()).toBe(404);
  expect((await request.get("/api/v1/sectors/not-a-sector")).status()).toBe(404);
  expect((await request.get("/api/v1/sectors/100%25")).status()).toBe(404);
});

test("lens endpoints keep each lens's own ranking and link from the lens page", async ({ request }) => {
  const page = await request.get("/lenses/buyback-cannibals");
  expect(page.headers()["link"]).toContain('</api/public/lenses/buyback-cannibals?format=markdown>; rel="alternate"; type="text/markdown"');
  const lens = await (await request.get("/api/v1/lenses/buyback-cannibals?limit=10")).json();
  expect(lens).toMatchObject({ lens: "buyback-cannibals", title: "Buybacks", returned: lens.companies.length });
  const shrinkage = lens.companies.map((c: { net_dilution_4y_cagr_pct: number }) => c.net_dilution_4y_cagr_pct);
  expect(shrinkage).toEqual([...shrinkage].sort((a, b) => a - b));
  const text = await (await request.get("/api/v1/lenses/buyback-cannibals?limit=10", { headers: markdown })).text();
  expect(text).toContain(`| 1 | [${lens.companies[0].ticker}]`);
  const mcpLens = await request.post("/api/mcp", {
    headers: { Accept: "application/json, text/event-stream" },
    data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "amber_get_lenses", arguments: { lens: "buyback-cannibals", limit: 10 } } },
  });
  expect((await mcpLens.json()).result.content[0].text).toBe(text);
  const mcpLensList = await request.post("/api/mcp", {
    headers: { Accept: "application/json, text/event-stream" },
    data: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "amber_get_lenses", arguments: {} } },
  });
  expect((await mcpLensList.json()).result.content[0].text).toContain("buyback-cannibals");
  expect((await request.get("/api/v1/lenses/not-a-lens")).status()).toBe(404);
  expect((await request.get("/api/v1/lenses/buyback-cannibals?limit=0")).status()).toBe(400);
});
