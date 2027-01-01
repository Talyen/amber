import { createHmac, randomUUID } from "node:crypto";
import { accountHeaders, expect, test } from "./fixtures";

test("anonymous auth session checks short-circuit without a session cookie", async ({ request }) => {
  const response = await request.get("/api/auth/get-session");
  expect(response.status()).toBe(200);
  expect(await response.text()).toBe("null");
  expect(response.headers()["cache-control"]).toBe("private, no-store");
  expect(response.headers()["set-cookie"]).toContain("amber_auth_hint=0");
});

test("SVG badge endpoint escapes untrusted tickers and serves valid metric badges", async ({ request }) => {
  const xss = await request.get("/api/badge/%3Cscript%3Ealert(1)%3C%2Fscript%3E");
  expect(xss.status()).toBe(404);
  expect(xss.headers()["content-type"]).toContain("image/svg+xml");
  const xssBody = await xss.text();
  expect(xssBody).not.toContain("<script>");
  expect(xssBody).toContain("&lt;SCRIPT&gt;");

  const valid = await request.get("/api/badge/NVDA?metric=sbc");
  expect(valid.status()).toBe(200);
  expect(valid.headers()["content-type"]).toContain("image/svg+xml");
  expect(await valid.text()).toContain("NVDA SBC");
});

test("MCP endpoint enforces origin checks, SSE 405, batch limits, and JSON-RPC error codes", async ({ request }) => {
  const crossOrigin = await request.post("/api/mcp", {
    headers: { Origin: "https://evil.example.test" },
    data: { jsonrpc: "2.0", id: 1, method: "tools/list" },
  });
  expect(crossOrigin.status()).toBe(403);

  const sse = await request.get("/api/mcp", { headers: { Accept: "text/event-stream" } });
  expect(sse.status()).toBe(405);
  expect(sse.headers()["allow"]).toContain("POST");

  const emptyBatch = await request.post("/api/mcp", { data: [] });
  expect(emptyBatch.status()).toBe(400);
  expect((await emptyBatch.json()).error.code).toBe(-32600);

  const oversizedBatch = await request.post("/api/mcp", {
    data: Array.from({ length: 11 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "tools/list" })),
  });
  expect(oversizedBatch.status()).toBe(400);
  expect((await oversizedBatch.json()).error.code).toBe(-32600);

  const malformed = await request.post("/api/mcp", {
    headers: { "Content-Type": "application/json" },
    data: Buffer.from("{not json"),
  });
  expect(malformed.status()).toBe(400);
  expect((await malformed.json()).error.code).toBe(-32700);

  const unknownTool = await request.post("/api/mcp", {
    data: { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "nonexistent_tool", arguments: {} } },
  });
  expect(unknownTool.status()).toBe(200);
  expect((await unknownTool.json()).error.code).toBe(-32601);
});

test("revalidate rejects unauthorized callers and malformed scopes", async ({ request }) => {
  test.skip(!process.env.AMBER_TEST_POSTGRES_URL, "Requires fixture REVALIDATE_SECRET.");
  expect((await request.post("/api/revalidate", { data: { scope: "filings" } })).status()).toBe(401);
  expect((await request.post("/api/revalidate", {
    headers: { Authorization: "Bearer wrong-secret" },
    data: { scope: "filings" },
  })).status()).toBe(401);
  expect((await request.post("/api/revalidate", {
    headers: { Authorization: "Bearer local-fixture-purge" },
    data: { scope: "unknown-scope" },
  })).status()).toBe(400);
});

test("saved screens enforce authentication and cross-user deletion isolation", async ({ db, request }) => {
  expect((await request.post("/api/saved-screens", {
    data: { name: "Anon Screen", filters: { sector: "Semiconductors" } },
  })).status()).toBe(401);

  const ownerHeaders = accountHeaders("owner");
  const readerHeaders = accountHeaders("reader");
  const created = await request.post("/api/saved-screens", {
    headers: ownerHeaders,
    data: { name: "Owner Isolated Screen", filters: { sector: "Semiconductors" } },
  });
  expect(created.status()).toBe(200);
  const { screen } = await created.json();

  // Reader attempting to delete Owner's screen must not remove it.
  await request.delete(`/api/saved-screens?id=${encodeURIComponent(screen.id)}`, { headers: readerHeaders });
  const stillThere = await db.query("SELECT id FROM user_saved_screens WHERE id = $1", [screen.id]);
  expect(stillThere.rowCount).toBe(1);

  // Owner can delete their own screen.
  await request.delete(`/api/saved-screens?id=${encodeURIComponent(screen.id)}`, { headers: ownerHeaders });
  const gone = await db.query("SELECT id FROM user_saved_screens WHERE id = $1", [screen.id]);
  expect(gone.rowCount).toBe(0);
});

test("account profile enforces handle uniqueness, cross-user portfolio isolation, and cascading account deletion", async ({ db, request }) => {
  const disposableId = `disposable-${randomUUID().slice(0, 8)}`;
  const disposableToken = `${disposableId}-token`;
  const disposableEmail = `${disposableId}@example.test`;
  const disposableHandle = `Del_${randomUUID().slice(0, 6)}`;
  const takenHandle = `Taken_${randomUUID().slice(0, 6)}`;
  const otherEntryId = `other-entry-${randomUUID().slice(0, 8)}`;
  const ownEntryId = `own-entry-${randomUUID().slice(0, 8)}`;

  await db.query(
    `INSERT INTO "user" (id, name, email, email_verified, handle) VALUES ($1, 'Disposable', $2, true, $3)`,
    [disposableId, disposableEmail, disposableHandle]
  );
  await db.query(
    `INSERT INTO session (id, token, user_id, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')`,
    [`sess-${disposableId}`, disposableToken, disposableId]
  );
  await db.query(
    `INSERT INTO user_watchlists (id, user_id, ticker) VALUES ($1, $2, 'NVDA')`,
    [`${disposableId}:NVDA`, disposableId]
  );
  await db.query(
    `INSERT INTO alert_subscriptions (id, email, ticker) VALUES ($1, $2, 'NVDA')`,
    [`alert-${disposableId}`, disposableEmail]
  );
  await db.query(
    `INSERT INTO arena_portfolios (id, user_id, handle, title, thesis, period_key, locked_at, is_bot)
     VALUES ($1, $2, $3, 'Own Entry', '', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM'), now(), 0),
            ($4, 'reader', $5, 'Other Entry', '', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM'), now(), 0)`,
    [ownEntryId, disposableId, disposableHandle, otherEntryId, takenHandle]
  );

  const signature = createHmac("sha256", process.env.AMBER_BROWSER_TEST_AUTH_SECRET!).update(disposableToken).digest("base64");
  const headers = { Cookie: `better-auth.session_token=${encodeURIComponent(`${disposableToken}.${signature}`)}` };

  try {
    // Handle collision returns 409.
    const collision = await request.patch("/api/account/profile", {
      headers,
      data: { handle: takenHandle.toLowerCase(), avatarIcon: "compass" },
    });
    expect(collision.status()).toBe(409);

    // Invalid scope returns 400.
    expect((await request.delete("/api/account/profile?scope=invalid", { headers })).status()).toBe(400);

    // Cross-user portfolio withdrawal returns 409 and leaves reader's entry intact.
    const crossDelete = await request.delete(`/api/account/profile?scope=portfolio&id=${encodeURIComponent(otherEntryId)}`, { headers });
    expect(crossDelete.status()).toBe(409);
    expect((await db.query("SELECT id FROM arena_portfolios WHERE id = $1", [otherEntryId])).rowCount).toBe(1);

    // Full account deletion cascades across user, session, watchlists, arena entries, and alert subscriptions.
    const deleted = await request.delete("/api/account/profile?scope=account", { headers });
    expect(deleted.status()).toBe(200);
    expect((await db.query(`SELECT id FROM "user" WHERE id = $1`, [disposableId])).rowCount).toBe(0);
    expect((await db.query(`SELECT id FROM session WHERE user_id = $1`, [disposableId])).rowCount).toBe(0);
    expect((await db.query(`SELECT id FROM user_watchlists WHERE user_id = $1`, [disposableId])).rowCount).toBe(0);
    expect((await db.query(`SELECT id FROM arena_portfolios WHERE user_id = $1`, [disposableId])).rowCount).toBe(0);
    expect((await db.query(`SELECT id FROM alert_subscriptions WHERE email = $1`, [disposableEmail])).rowCount).toBe(0);
  } finally {
    await db.query("DELETE FROM arena_portfolios WHERE id IN ($1, $2)", [otherEntryId, ownEntryId]);
    await db.query("DELETE FROM alert_subscriptions WHERE email = $1", [disposableEmail]);
    await db.query(`DELETE FROM "user" WHERE id = $1`, [disposableId]);
  }
});

test("cached REST and MCP calls answer without writing to Postgres", async ({ db, request }) => {
  const stored = async () => (await db.query(
    "SELECT coalesce(sum(count), 0)::int AS total FROM api_usage_counts",
  )).rows[0].total as number;
  const before = await stored();

  const headers = { "User-Agent": "curl/8.4.0" };
  expect((await request.get("/api/public/t/NVDA", { headers })).ok()).toBe(true);
  const discovery = ["initialize", "server/discover", "tools/list", "resources/list", "prompts/list", "ping"];
  const mcp = await request.post("/api/mcp", {
    headers: { ...headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    data: [
      ...discovery.map((method, id) => ({ jsonrpc: "2.0", id, method })),
      ...[7, 8].map(id => ({ jsonrpc: "2.0", id, method: "tools/call",
        params: { name: "amber_get_company", arguments: { ticker: "NVDA" } } })),
    ],
  });
  expect(mcp.ok()).toBe(true);
  expect((await mcp.json()).map((reply: { id: number }) => reply.id)).toEqual([0, 1, 2, 3, 4, 5, 7, 8]);
  expect(await stored()).toBe(before);
});

test("search-index presets, revision, ticker filings, and digest unsubscribe enforce contracts", async ({ request }) => {
  const presets = await request.get("/api/search-index/presets");
  expect(presets.status()).toBe(200);
  const presetRows = await presets.json();
  expect(Array.isArray(presetRows) && presetRows.length).toBeGreaterThan(0);
  expect(presetRows[0]).toMatchObject({ ticker: expect.any(String), scenarioBasis: expect.any(Object) });
  expect(presetRows[0].officialValuation).toBeUndefined();

  const revision = await request.get("/api/search-index/revision");
  expect(revision.status()).toBe(200);
  expect(revision.headers()["cache-control"]).toContain("no-store");
  expect(await revision.json()).toHaveProperty("revision");

  const filings = await request.get("/api/ticker-filings/NVDA");
  expect(filings.status()).toBe(200);
  expect(Array.isArray(await filings.json())).toBe(true);
  expect((await request.get("/api/ticker-filings/INVALID$TICKER")).status()).toBe(404);
  expect((await request.get("/api/ticker-filings/ZZZZZ")).status()).toBe(404);

  expect((await request.get("/api/digest-unsubscribe")).status()).toBe(400);
  expect((await request.post("/api/digest-unsubscribe", { form: { "List-Unsubscribe": "One-Click" } })).status()).toBe(400);
});
