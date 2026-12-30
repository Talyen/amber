import { expect, test } from "./fixtures";

test.skip(!process.env.AMBER_TEST_POSTGRES_URL, "Requires disposable local Postgres.");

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
