import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, test } from "node:test";
import { apiClientGroup, apiOutcome, mcpOperation, restOperation } from "../src/lib/api-usage-groups.ts";

test("API usage maps high-cardinality inputs to bounded dimensions", () => {
  assert.equal(apiClientGroup("Mozilla/5.0 AppleWebKit/537.36; ChatGPT-User/1.0"), "openai");
  assert.equal(apiClientGroup("SomethingElse/2"), "other");
  assert.equal(apiClientGroup(null), "unknown");
  assert.equal(restOperation("/api/public/t/NVDA"), "company");
  assert.equal(restOperation("/api/public/unknown"), "other");
  assert.equal(mcpOperation("tools/call", "drop table; --"), "unknown_tool");
  assert.equal(mcpOperation("custom/unknown"), "other");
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
