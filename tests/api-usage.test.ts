import assert from "node:assert/strict";
import test from "node:test";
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
