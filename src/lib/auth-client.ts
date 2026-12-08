"use client";

import { createAuthClient } from "better-auth/react";
import { magicLinkClient } from "better-auth/client/plugins";

const ANONYMOUS_HINT_RE = /(?:^|;\s*)amber_auth_hint=0(?:;|$)/;

const customFetchImpl: typeof fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  if (
    typeof document !== "undefined" &&
    method === "GET" &&
    url.includes("/api/auth/get-session") &&
    ANONYMOUS_HINT_RE.test(document.cookie)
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
