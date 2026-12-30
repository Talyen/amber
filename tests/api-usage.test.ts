import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, test } from "node:test";
import { apiClientGroup, apiOutcome, mcpOperation, restOperation } from "../src/lib/api-usage-groups.ts";

test("API usage groups clients into coarse families without keeping the raw agent", () => {
  assert.equal(apiClientGroup("amber-finance-python/0.1.0 (+https://amberstocks.com/docs)"), "amber_python");
  assert.equal(apiClientGroup("Claude-User/1.0"), "claude");
  assert.equal(apiClientGroup("Mozilla/5.0 AppleWebKit/537.36; ChatGPT-User/1.0"), "openai");
  assert.equal(apiClientGroup("python-httpx/0.27"), "python");
  assert.equal(apiClientGroup("curl/8.4.0"), "curl");
  assert.equal(apiClientGroup("Mozilla/5.0 (Macintosh)"), "browser");
  assert.equal(apiClientGroup("SomethingElse/2"), "other");
  assert.equal(apiClientGroup(null), "unknown");
});

test("API usage names operations without tickers or arbitrary tool names", () => {
  assert.equal(restOperation("/api/public/t/NVDA"), "company");
  assert.equal(restOperation("/api/v1/screener"), "screener");
  assert.equal(restOperation("/api/public/signals"), "signals");
  assert.equal(restOperation("/api/public/unknown"), "other");
  assert.equal(mcpOperation("tools/call", "amber_get_company"), "amber_get_company");
  assert.equal(mcpOperation("tools/call", "drop table; --"), "unknown_tool");
  assert.equal(mcpOperation("tools/list"), "tools/list");
  assert.equal(mcpOperation("server/discover"), "server/discover");
  assert.equal(mcpOperation("resources/list"), "resources/list");
  assert.equal(mcpOperation("tasks/list"), "tasks/list");
  assert.equal(mcpOperation("custom/unknown"), "other");
});

test("API usage outcomes separate rate limits from client and server errors", () => {
  assert.deepEqual([200, 404, 429, 503].map(apiOutcome), ["ok", "client_error", "rate_limited", "server_error"]);
});

test("each call becomes one metric with coarse dimensions and a metric failure never reaches the caller", async (t) => {
  const recorded: unknown[] = [];
  let failing = false;
  Object.assign(globalThis, { __amberMetric: (...call: unknown[]) => {
    if (failing) throw new Error("metric pipe failed");
    recorded.push(call);
  } });
  const hooks = registerHooks({
    resolve: (specifier, context, nextResolve) => specifier === "@vercel/functions"
      ? { url: "data:text/javascript,export const metric = (...call) => globalThis.__amberMetric(...call)", shortCircuit: true }
      : nextResolve(specifier, context),
  });
  after(() => hooks.deregister());
  const { recordApiUsage } = await import("../src/lib/api-usage.ts");
  const request = new Request("https://amberstocks.com/api/mcp", { headers: { "User-Agent": "curl/8.4.0" } });

  recordApiUsage(request, "mcp", [
    { operation: "amber_get_company", outcome: "ok" },
    { operation: "unknown_tool", outcome: "client_error" },
  ]);
  assert.deepEqual(recorded, [
    ["api.requests", 1, { surface: "mcp", operation: "amber_get_company", client: "curl", outcome: "ok" }],
    ["api.requests", 1, { surface: "mcp", operation: "unknown_tool", client: "curl", outcome: "client_error" }],
  ]);

  failing = true;
  t.mock.method(console, "error", () => {});
  assert.doesNotThrow(() => recordApiUsage(request, "rest", [{ operation: "company", outcome: "ok" }]));
});
