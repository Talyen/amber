"use client";

import { createAuthClient } from "better-auth/react";
import { magicLinkClient } from "better-auth/client/plugins";

const ANONYMOUS_HINT_RE = /(?:^|;\s*)amber_auth_hint=0(?:;|$)/;
const AUTHENTICATED_HINT_RE = /(?:^|;\s*)amber_auth_hint=1(?:;|$)/;
// In production, sign-in/callback sets amber_auth_hint=1 (matching Better Auth's 7d session),
// so first-time anonymous visitors and JS crawlers never need to invoke /api/auth/get-session.
const REQUIRE_AUTH_HINT =
  process.env.NODE_ENV === "production" && process.env.AMBER_OFFLINE_BROWSER_BUILD !== "1";

const customFetchImpl: typeof fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  if (
    typeof document !== "undefined" &&
    method === "GET" &&
    url.includes("/api/auth/get-session") &&
    (REQUIRE_AUTH_HINT
      ? !AUTHENTICATED_HINT_RE.test(document.cookie)
      : ANONYMOUS_HINT_RE.test(document.cookie))
  ) {
    return new Response("null", {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  return fetch(input, init);
};

export const authClient = createAuthClient({
  plugins: [magicLinkClient()],
  fetchOptions: { customFetchImpl },
});
