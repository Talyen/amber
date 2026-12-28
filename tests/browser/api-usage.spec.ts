import { expect, test } from "./fixtures";

test.skip(!process.env.AMBER_TEST_POSTGRES_URL, "Requires disposable local Postgres.");

test("REST and MCP calls are counted by operation and client family", async ({ db, request }) => {
  const count = async (surface: string, operation: string) => (await db.query(
    "SELECT coalesce(sum(count), 0)::int AS total FROM api_usage_counts WHERE surface = $1 AND operation = $2 AND client_group = 'curl' AND outcome = 'ok'",
    [surface, operation],
  )).rows[0].total as number;
  const restBefore = await count("rest", "company");
  const mcpBefore = await count("mcp", "amber_get_company");

  const discovery = ["initialize", "server/discover", "tools/list", "resources/list", "prompts/list", "ping"];
  const counts = () => Promise.all(discovery.map(method => count("mcp", method)));
  const before = await counts();
  const headers = { "User-Agent": "curl/8.4.0" };
  expect((await request.get("/api/public/t/NVDA", { headers })).ok()).toBe(true);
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

  await expect.poll(() => count("rest", "company")).toBe(restBefore + 1);
  await expect.poll(() => count("mcp", "amber_get_company")).toBe(mcpBefore + 2);
  expect(await counts()).toEqual(before);
  const stored = await db.query("SELECT DISTINCT client_group FROM api_usage_counts");
  expect(stored.rows.map(row => row.client_group)).not.toContain("curl/8.4.0");
});
