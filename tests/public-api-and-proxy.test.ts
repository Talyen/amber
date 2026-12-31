import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { prefersMarkdown } from "../src/lib/http-accept.ts";
import { loadAppSource } from "./helpers/app-source.ts";

const nextServerUrl = pathToFileURL(resolve("node_modules/next/server.js")).href;
loadAppSource({
  "@/db": "export const getDb = () => null;",
  "@/lib/api-usage": "export const apiOutcome = (s) => s; export const restOperation = () => 'company'; export const recordApiUsage = () => {};",
  "next/server": `export * from ${JSON.stringify(nextServerUrl)};`,
});

const { NextRequest } = await import("next/server.js");
const { consumeQuota, servePublicApi } = await import("../src/lib/public-api.ts");
const { proxy } = await import("../src/proxy.ts");

test("quoted parameters cannot override the actual Markdown quality", () => {
  assert.equal(prefersMarkdown('text/markdown;note="a;q=0;w";q=1, text/html;q=0.5', "text/html"), true);
  assert.equal(prefersMarkdown('text/markdown;note="a\\"b,c;q=1;w";q=0, text/html;q=0.5', "text/html"), false);
});

test("consumeQuota isolates clients by first forwarded IP and fails closed in production without DB", async (t) => {
  const prevVercel = process.env.VERCEL;
  const prevEnv = process.env.VERCEL_ENV;
  process.env.VERCEL = "1";
  delete process.env.VERCEL_ENV;
  t.after(() => {
    if (prevVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = prevVercel;
    if (prevEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = prevEnv;
  });

  const reqA = new Request("https://amberstocks.com/api/v1/t/NVDA", {
    headers: { "x-vercel-forwarded-for": "203.0.113.10, 198.51.100.2" },
  });
  const reqB = new Request("https://amberstocks.com/api/v1/t/NVDA", {
    headers: { "x-vercel-forwarded-for": "203.0.113.11, 198.51.100.2" },
  });

  assert.equal((await consumeQuota(reqA, "ip-chain-test", 1)).allowed, true);
  assert.equal((await consumeQuota(reqA, "ip-chain-test", 1)).allowed, false);
  // Second client behind the same proxy chain gets its own quota bucket.
  assert.equal((await consumeQuota(reqB, "ip-chain-test", 1)).allowed, true);

  process.env.VERCEL_ENV = "production";
  await assert.rejects(
    () => consumeQuota(reqA, "persistent-prod-test", 5, { persistent: true }),
    /quota storage is unavailable/i
  );
});

test("servePublicApi enforces version checks, CDN cache tiers, and safe 500 error isolation", async (t) => {
  t.mock.method(console, "error", () => {});

  const badVersion = await servePublicApi(
    new Request("https://amberstocks.com/api/v1/t/NVDA", { headers: { "X-API-Version": "2.0" } }),
    async () => Response.json({ ok: true })
  );
  assert.equal(badVersion.status, 400);
  assert.equal((await badVersion.json()).code, "unsupported_api_version");

  const ok = await servePublicApi(
    new Request("https://amberstocks.com/api/v1/t/NVDA"),
    async () => Response.json({ ok: true })
  );
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get("vercel-cdn-cache-control") ?? "", /s-maxage=86400/);
  assert.equal(ok.headers.get("access-control-allow-origin"), "*");

  const notFound = await servePublicApi(
    new Request("https://amberstocks.com/api/v1/t/UNKNOWN"),
    async () => Response.json({ error: "missing" }, { status: 404 })
  );
  assert.equal(notFound.status, 404);
  assert.equal(notFound.headers.get("vercel-cdn-cache-control"), "public, s-maxage=3600");

  const failed = await servePublicApi(
    new Request("https://amberstocks.com/api/v1/t/NVDA"),
    async () => {
      throw new Error("secret database connection string");
    }
  );
  assert.equal(failed.status, 500);
  assert.equal(failed.headers.get("vercel-cdn-cache-control"), null);
  const body = await failed.json();
  assert.equal(body.code, "internal_error");
  assert.equal(JSON.stringify(body).includes("secret database"), false);
});

test("proxy canonicalizes lowercase tickers, rewrites non-canonical pairs, and strips spoofed fallback headers", () => {
  const tickerRedirect = proxy(new NextRequest("https://amberstocks.com/t/brk.b/filings"));
  assert.equal(tickerRedirect.status, 308);
  assert.equal(tickerRedirect.headers.get("location"), "https://amberstocks.com/t/BRK.B/filings");

  const rscTicker = proxy(new NextRequest("https://amberstocks.com/t/nvda", { headers: { rsc: "1" } }));
  assert.equal(rscTicker.status, 200);

  const postTicker = proxy(new NextRequest("https://amberstocks.com/t/nvda", { method: "POST" }));
  assert.equal(postTicker.status, 200);

  const compareRewrite = proxy(new NextRequest("https://amberstocks.com/compare/nvda-vs-aapl"));
  assert.equal(
    compareRewrite.headers.get("x-middleware-rewrite"),
    "https://amberstocks.com/api/comparison-redirect/nvda-vs-aapl"
  );

  const sameTickerCompare = proxy(new NextRequest("https://amberstocks.com/compare/aapl-vs-aapl"));
  assert.equal(sameTickerCompare.headers.get("x-middleware-rewrite"), null);

  const spoofedHtml = proxy(new NextRequest("https://amberstocks.com/unknown-page", {
    headers: { accept: "text/html", "x-amber-markdown-fallback": "1" },
  }));
  assert.equal(spoofedHtml.headers.get("x-middleware-request-x-amber-markdown-fallback"), null);

  const legitimateMarkdown = proxy(new NextRequest("https://amberstocks.com/unknown-page", {
    headers: { accept: "text/markdown" },
  }));
  assert.equal(legitimateMarkdown.headers.get("x-middleware-request-x-amber-markdown-fallback"), "1");
});
