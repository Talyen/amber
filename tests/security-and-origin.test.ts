import assert from "node:assert/strict";
import { test } from "node:test";
import { digestActionUrl, digestPage, digestToken } from "../src/lib/digest-actions.ts";
import { distributionRoute, distributionSource, parseDistributionEvent } from "../src/lib/distribution.ts";
import { isSameOrigin } from "../src/lib/request-origin.ts";
import { loadAppSource } from "./helpers/app-source.ts";

loadAppSource({
  "@/db": "export const getDb = () => null;",
  "@/db/schema": "export const user = {}; export const session = {}; export const account = {}; export const verification = {};",
});

const { hasSessionCookie } = await import("../src/lib/auth.ts");

test("isSameOrigin rejects missing origin, cross-site fetches, and host spoofing while honoring reverse-proxy HTTPS", () => {
  const mk = (url: string, headers: Record<string, string>) => new Request(url, { method: "POST", headers });

  assert.equal(isSameOrigin(mk("https://amberstocks.com/api/distribution", {})), false);
  assert.equal(
    isSameOrigin(mk("https://amberstocks.com/api/distribution", {
      origin: "https://amberstocks.com",
      "sec-fetch-site": "cross-site",
    })),
    false
  );
  assert.equal(
    isSameOrigin(mk("https://amberstocks.com/api/distribution", {
      origin: "https://amberstocks.com.evil.test",
      "sec-fetch-site": "same-origin",
    })),
    false
  );
  assert.equal(
    isSameOrigin(mk("http://internal.vercel/api/distribution", {
      host: "amberstocks.com",
      "x-forwarded-proto": "https",
      origin: "https://amberstocks.com",
      "sec-fetch-site": "same-origin",
    })),
    true
  );
  assert.equal(
    isSameOrigin(mk("http://127.0.0.1:3000/api/distribution", {
      origin: "http://127.0.0.1:3000",
    })),
    true
  );
});

test("hasSessionCookie detects Better Auth session cookies without matching prefixed lookalikes", () => {
  assert.equal(hasSessionCookie(new Headers()), false);
  assert.equal(hasSessionCookie(new Headers({ cookie: "my_better-auth.session_token=abc" })), false);
  assert.equal(hasSessionCookie(new Headers({ cookie: "theme=dark; better-auth.session_token=abc" })), true);
  assert.equal(hasSessionCookie(new Headers({ cookie: "__Secure-better-auth.session_token=abc" })), true);
  assert.equal(hasSessionCookie(new Headers({ cookie: "a=1; __Secure-better-auth.session_token=abc; b=2" })), true);
});

test("digest action helpers validate UUID tokens and emit strict CSP and anti-referrer headers", () => {
  const validUuid = "123e4567-e89b-12d3-a456-426614174000";
  assert.equal(digestToken(new Request(digestActionUrl("https://amberstocks.com", "confirm", validUuid))), validUuid);
  assert.equal(digestToken(new Request("https://amberstocks.com/api/digest-confirm?token=not-a-uuid")), null);
  assert.equal(digestToken(new Request("https://amberstocks.com/api/digest-confirm")), null);

  const page = digestPage("Confirm?", 200, "unsubscribe");
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  assert.equal(page.headers.get("x-robots-tag"), "noindex, nofollow");
  const csp = page.headers.get("content-security-policy") ?? "";
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /form-action 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
});

test("distribution analytics classify referrers safely and reject non-allowlisted event payloads", () => {
  assert.equal(distributionRoute("/"), "home");
  assert.equal(distributionRoute("/t/NVDA"), "company");
  assert.equal(distributionRoute("/t/NVDA/valuation"), "valuation");
  assert.equal(distributionRoute("/docs"), "developer");
  assert.equal(distributionRoute("/settings"), null);

  assert.equal(distributionSource("", "amberstocks.com"), "direct");
  assert.equal(distributionSource("https://www.amberstocks.com/feed", "amberstocks.com"), "same_site");
  assert.equal(distributionSource("https://chatgpt.com/c/123", "amberstocks.com"), "chatgpt");
  assert.equal(distributionSource("https://writer.substack.com/p/post", "amberstocks.com"), "substack");
  assert.equal(distributionSource("https://www.google.co.uk/search?q=amber", "amberstocks.com"), "search");
  assert.equal(distributionSource("not a valid url", "amberstocks.com"), "other");

  assert.deepEqual(parseDistributionEvent({ route: "company", source: "chatgpt", event: "chart_copy" }), {
    route: "company",
    source: "chatgpt",
    event: "chart_copy",
  });
  assert.equal(parseDistributionEvent({ route: "NVDA", source: "chatgpt", event: "chart_copy" }), null);
  assert.equal(parseDistributionEvent({ route: "company", source: "evil", event: "chart_copy" }), null);
  assert.equal(parseDistributionEvent(null), null);
});
