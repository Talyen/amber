export type ApiSurface = "rest" | "mcp";
export type ApiOutcome = "ok" | "client_error" | "rate_limited" | "server_error";

const clients: [string, RegExp][] = [
  ["amber_python", /amber-finance-python/i],
  ["claude", /claude|anthropic/i],
  ["openai", /chatgpt|openai|gptbot/i],
  ["perplexity", /perplexity/i],
  ["gemini", /gemini|google/i],
  ["cursor", /cursor/i],
  ["curl", /^curl\//i],
  ["python", /python|httpx|aiohttp|requests/i],
  ["node", /node|undici|axios|deno|bun/i],
  ["browser", /mozilla\//i],
];

/** Groups a User-Agent into a coarse client family; the raw string is never stored. */
export function apiClientGroup(userAgent: string | null): string {
  if (!userAgent) return "unknown";
  return clients.find(([, pattern]) => pattern.test(userAgent))?.[0] ?? "other";
}

export function apiOutcome(status: number): ApiOutcome {
  if (status === 429) return "rate_limited";
  if (status >= 500) return "server_error";
  if (status >= 400) return "client_error";
  return "ok";
}

/** Names the REST operation from its path, folding tickers so counts stay aggregate. */
export function restOperation(path: string): string {
  const [, , version, resource] = path.split("/");
  if (version !== "public" && version !== "v1") return "other";
  if (resource === "t") return "company";
  if (resource === "screener" || resource === "signals" || resource === "sectors" || resource === "lenses") return resource;
  return "other";
}

const KNOWN_MCP_METHODS = new Set([
  "initialize",
  "server/discover",
  "tools/list",
  "ping",
  "resources/list",
  "resources/templates/list",
  "prompts/list",
  "logging/setLevel",
  "completion/complete",
  "tasks/list",
  "notifications/initialized",
]);

export function mcpOperation(method: string, tool?: string): string {
  if (method === "tools/call") return /^amber_[a-z_]{1,40}$/.test(tool ?? "") ? tool! : "unknown_tool";
  return KNOWN_MCP_METHODS.has(method) ? method : "other";
}
