import { expect, test } from "@playwright/test";
import { Client } from "pg";

test.skip(!process.env.AMBER_TEST_POSTGRES_URL, "Requires disposable local Postgres.");

test("REST and MCP calls are counted by operation and client family", async ({ request }) => {
  const db = new Client({ connectionString: process.env.AMBER_BROWSER_TEST_DATABASE_URL });
  await db.connect();
  try {
    const count = async (surface: string, operation: string) => (await db.query(
      "SELECT coalesce(sum(count), 0)::int AS total FROM api_usage_counts WHERE surface = $1 AND operation = $2 AND client_group = 'curl' AND outcome = 'ok'",
      [surface, operation],
    )).rows[0].total as number;
    const restBefore = await count("rest", "company");
    const mcpBefore = await count("mcp", "amber_get_company");

    const headers = { "User-Agent": "curl/8.4.0" };
    expect((await request.get("/api/public/t/NVDA", { headers })).ok()).toBe(true);
    const mcp = await request.post("/api/mcp", {
      headers: { ...headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "amber_get_company", arguments: { ticker: "NVDA" } } },
    });
    expect(mcp.ok()).toBe(true);

    await expect.poll(() => count("rest", "company")).toBe(restBefore + 1);
    await expect.poll(() => count("mcp", "amber_get_company")).toBe(mcpBefore + 1);
    const stored = await db.query("SELECT DISTINCT client_group FROM api_usage_counts");
    expect(stored.rows.map(row => row.client_group)).not.toContain("curl/8.4.0");
  } finally {
    await db.end();
  }
});
