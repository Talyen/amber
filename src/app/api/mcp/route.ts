import { NextResponse } from "next/server";
import { mediaTypeQuality } from "@/lib/http-accept";
import { consumeQuota } from "@/lib/public-api";
import { apiClientGroup, mcpOperation, recordApiUsage, type ApiOutcome } from "@/lib/api-usage";
import {
  normalizeTickerSymbol,
  parseTickerListInput,
  parseWholeNumberArg,
  resolveTickerFromIndex,
} from "@/lib/mcp-input";
import {
  MAX_COMPARE_TICKERS,
  MCP_PROTOCOL_VERSION,
  MCP_SERVER_VERSION,
  MCP_TOOLS,
} from "@/lib/mcp-metadata";
import { SITE_NAME, SITE_URL } from "@/lib/site";

const MAX_MCP_BATCH_SIZE = 10;
const MCP_RATE_LIMIT = 60;
const MCP_LIVENESS_PROBER_RE = /mcpbeat|SentinelOracle|HostedMCPBot|contextdogbot|alalanet-prober|MCPWatch|Glama\/|ainet-probe|RankSharkBot/i;

function isOperatingShadowPreview() {
  return process.env.NODE_ENV === "development" && Boolean(process.env.AMBER_OPERATING_PREVIEW_DIR);
}

type RpcId = string | number | null;
const CORS_HEADERS = { "Access-Control-Allow-Origin": "*" };
const HTTP_HEADERS = { ...CORS_HEADERS, Vary: "Accept, Origin" };

function rpcOk(id: RpcId, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id: RpcId, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isAllowedOrigin(request: Request) {
  const origin = request.headers.get("origin");
  return origin === null || origin === new URL(SITE_URL).origin || origin === new URL(request.url).origin;
}

export function OPTIONS(request: Request) {
  if (!isAllowedOrigin(request)) return new Response(null, { status: 403, headers: HTTP_HEADERS });
  return new Response(null, {
    status: 204,
    headers: {
      ...HTTP_HEADERS,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id",
    },
  });
}

export function GET(request: Request) {
  if (!isAllowedOrigin(request)) return new Response(null, { status: 403, headers: HTTP_HEADERS });
  if (mediaTypeQuality(request.headers.get("accept"), "text/event-stream") > 0) {
    return new Response(null, {
      status: 405,
      headers: { ...HTTP_HEADERS, Allow: "POST, OPTIONS", "Cache-Control": "public, s-maxage=86400" },
    });
  }
  return NextResponse.json(
    {
      name: `${SITE_NAME} MCP Server`,
      protocolVersion: MCP_PROTOCOL_VERSION,
      transport: "streamable-http",
      endpoint: `${SITE_URL}/api/mcp`,
      documentation: `${SITE_URL}/llms.txt`,
      openapi: `${SITE_URL}/openapi.json`,
      tools: MCP_TOOLS.map((t) => ({ name: t.name, description: t.description })),
    },
    { headers: { ...HTTP_HEADERS, "Cache-Control": "public, s-maxage=86400" } }
  );
}

export async function POST(request: Request) {
  if (!isAllowedOrigin(request)) return new Response(null, { status: 403, headers: HTTP_HEADERS });
  const quota = await consumeQuota(request, "mcp", MCP_RATE_LIMIT);
  if (!quota.allowed) {
    recordApiUsage(request, "mcp", [{ operation: "request", outcome: "rate_limited" }]);
    return NextResponse.json(
      rpcError(null, -32000, "Rate limit exceeded. Retry shortly."),
      {
        status: 429,
        headers: {
          ...HTTP_HEADERS,
          "Retry-After": String(quota.reset),
        },
      }
    );
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    recordApiUsage(request, "mcp", [{ operation: "request", outcome: "client_error" }]);
    return NextResponse.json(rpcError(null, -32700, "Parse error: invalid JSON."), { status: 400, headers: HTTP_HEADERS });
  }

  if (Array.isArray(body) && (!body.length || body.length > MAX_MCP_BATCH_SIZE)) {
    return NextResponse.json(
      rpcError(null, -32600, `Invalid request: batch size must be between 1 and ${MAX_MCP_BATCH_SIZE}.`),
      { status: 400, headers: HTTP_HEADERS }
    );
  }
  const messages = Array.isArray(body) ? body : [body];
  const client = apiClientGroup(request.headers.get("user-agent"));
  const answered = await Promise.all(messages.map((message) => handleMessage(message, client)));
  const isLivenessProber = MCP_LIVENESS_PROBER_RE.test(request.headers.get("user-agent") ?? "");
  const usageOps = messages.flatMap((message, index) => {
    const reply = answered[index];
    if (!reply || !isRecord(message) || typeof message.method !== "string") return [];
    if (message.method === "ping") return [];
    if (isLivenessProber && (
      message.method === "initialize" ||
      message.method === "server/discover" ||
      message.method === "tools/list" ||
      message.method === "resources/list" ||
      message.method === "resources/templates/list" ||
      message.method === "prompts/list"
    )) return [];
    const params = isRecord(message.params) ? message.params : undefined;
    const outcome: ApiOutcome = "error" in reply ? (reply.error.code === -32603 ? "server_error" : "client_error") : "ok";
    return [{ operation: mcpOperation(message.method, typeof params?.name === "string" ? params.name : undefined), outcome }];
  });
  if (usageOps.length > 0) {
    recordApiUsage(request, "mcp", usageOps);
  }
  const replies = answered.filter((reply) => reply !== undefined);
  return replies.length
    ? NextResponse.json(Array.isArray(body) ? replies : replies[0], { headers: {
        ...HTTP_HEADERS, ...(isOperatingShadowPreview() ? { "Cache-Control": "no-store" } : {}),
      } })
    : new Response(null, { status: 202, headers: HTTP_HEADERS });
}

async function handleMessage(body: unknown, client: string) {
  if (!isRecord(body) || body.jsonrpc !== "2.0") return rpcError(null, -32600, "Invalid request.");
  const { id, method, params } = body;
  if (!(typeof id === "string" || typeof id === "number" || id === null || id === undefined)) {
    return rpcError(null, -32600, "Invalid request ID.");
  }
  if (typeof method !== "string") {
    if (id !== undefined && ("result" in body || "error" in body)) return;
    return rpcError(id ?? null, -32600, "Invalid request.");
  }
  if (id === undefined || (id === null && method.startsWith("notifications/"))) return;

  try {
    return await callMethod(id, method, isRecord(params) ? params : undefined, client);
  } catch (error) {
    console.error("[amber-mcp] Request failed:", error);
    return rpcError(id, -32603, "Internal error.");
  }
}

async function callMethod(id: RpcId, method: string, params: Record<string, unknown> | undefined, client: string) {
  if (method === "initialize") {
    return rpcOk(id, {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: {
        name: "amber-finance",
        version: MCP_SERVER_VERSION,
      },
    });
  }

  if (method === "server/discover") {
    return rpcOk(id, {
      resultType: "complete",
      supportedVersions: [MCP_PROTOCOL_VERSION],
      capabilities: { tools: {} },
      _meta: {
        "io.modelcontextprotocol/serverInfo": {
          name: "amber-finance",
          version: MCP_SERVER_VERSION,
        },
      },
      instructions:
        "Read-only SEC EDGAR fundamentals, SBC-adjusted True Free Cash Flow, 4-year share dilution, Reverse DCF implied growth, 10-K/10-Q prose diffs, and Form 4 insider buys for 700+ US public companies.",
      ttlMs: 3600000,
      cacheScope: "public",
    });
  }

  if (method === "ping") {
    return rpcOk(id, {});
  }

  if (method === "tools/list") {
    return rpcOk(id, { tools: MCP_TOOLS });
  }

  if (method === "resources/list") {
    return rpcOk(id, { resources: [] });
  }

  if (method === "resources/templates/list") {
    return rpcOk(id, { resourceTemplates: [] });
  }

  if (method === "prompts/list") {
    return rpcOk(id, { prompts: [] });
  }

  if (method === "tools/call") {
    const toolName = typeof params?.name === "string" ? params.name : "";
    const args = isRecord(params?.arguments) ? params.arguments : {};

    if (toolName === "amber_get_company") {
      const rawTicker = args.ticker ?? args.symbol;
      const normalizedTicker = normalizeTickerSymbol(rawTicker);
      if (!normalizedTicker) {
        return rpcError(id, -32602, "Missing required argument: ticker");
      }
      const [
        { getCompanySnapshot, getFundamentalsIndex, getInsiderTradesForTickers },
        { getValuationLookups },
        { buildPublicCompanyPayload, formatCompanyMarkdown },
      ] = await Promise.all([
        import("@/data/repository"),
        import("@/lib/official-valuation-reader"),
        import("@/lib/agentic-data"),
      ]);
      let company = await getCompanySnapshot(normalizedTicker, { includeExcerpts: false });
      if (!company) {
        const index = await getFundamentalsIndex();
        const resolved = resolveTickerFromIndex(rawTicker, index);
        if (resolved && resolved !== normalizedTicker) {
          company = await getCompanySnapshot(resolved, { includeExcerpts: false });
        }
      }
      if (!company) {
        return rpcOk(id, {
          isError: true,
          content: [{ type: "text", text: `Ticker ${normalizedTicker} not found in Amber coverage.` }],
        });
      }
      const [insiders, lookups] = await Promise.all([
        getInsiderTradesForTickers([company.ticker], 5, true),
        getValuationLookups(),
      ]);
      const { operating, official } = lookups.company(company.ticker, company.cik);
      const payload = buildPublicCompanyPayload(company, insiders, operating, official);
      return rpcOk(id, {
        content: [{ type: "text", text: formatCompanyMarkdown(payload) }],
      });
    }

    if (toolName === "amber_screen_companies") {
      const [{ parseAgentScreenerFilters }, { getPublicScreener }] = await Promise.all([
        import("@/lib/agentic-data"),
        import("@/data/public-market"),
      ]);
      const parsed = parseAgentScreenerFilters((key) => args[key], "json");
      if ("error" in parsed) return rpcError(id, -32602, parsed.error);
      const { filters } = parsed;
      const { result } = await getPublicScreener({ limit: 15, ...filters });
      return rpcOk(id, {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      });
    }

    if (toolName === "amber_get_lenses") {
      const lensArg = typeof args.lens === "string" ? args.lens.trim() : "";
      const limit = parseWholeNumberArg(args.limit, 15, 1, 50);
      if (limit === null) {
        return rpcError(id, -32602, "limit must be a whole number from 1 to 50.");
      }
      const [lenses, { getPublicScreener }] = await Promise.all([
        import("@/lib/lens-agent"),
        import("@/data/public-market"),
      ]);
      if (!lensArg) {
        return rpcOk(id, {
          content: [{ type: "text", text: lenses.formatLensListMarkdown(lenses.buildLensList()) }],
        });
      }
      const lens = lenses.findLens(lensArg);
      if (!lens) {
        return rpcOk(id, {
          isError: true,
          content: [{ type: "text", text: `No curated lens matches "${lensArg}". Call amber_get_lenses without arguments to list all lenses.` }],
        });
      }
      const { result } = await getPublicScreener({ lens: lens.id, limit }, "lens");
      return rpcOk(id, {
        content: [{ type: "text", text: lenses.formatLensMarkdown(lenses.buildLensDetail(lens, result)) }],
      });
    }

    if (toolName === "amber_get_sector_benchmarks") {
      const sectorArg = typeof args.sector === "string" ? args.sector.trim() : "";
      const rawTicker = args.ticker ?? args.symbol;
      const normalizedTicker = normalizeTickerSymbol(rawTicker);
      const [{ getSectorRows }, sectors] = await Promise.all([
        import("@/data/public-market"),
        import("@/lib/sector-benchmarks"),
      ]);
      const rows = await getSectorRows();
      if (!sectorArg && !normalizedTicker) {
        return rpcOk(id, { content: [{ type: "text", text: sectors.formatSectorListMarkdown(sectors.buildSectorList(rows)) }] });
      }
      const resolvedTicker = normalizedTicker
        ? resolveTickerFromIndex(rawTicker, rows) ?? normalizedTicker
        : "";
      const sector = sectorArg
        ? sectors.findSector(rows, sectorArg)
        : rows.find((row) => row.ticker === resolvedTicker)?.sector ?? null;
      const detail = sector ? sectors.buildSectorDetail(rows, sector, resolvedTicker || undefined) : null;
      if (!detail || (resolvedTicker && !("company_vs_median" in detail))) {
        return rpcOk(id, {
          isError: true,
          content: [{ type: "text", text: sectorArg
            ? `${resolvedTicker ? `${resolvedTicker} is not a covered company in sector "${sectorArg}"` : `No covered sector matches "${sectorArg}"`}. Call without arguments to list sectors.`
            : `Ticker ${normalizedTicker} not found in Amber coverage.` }],
        });
      }
      return rpcOk(id, { content: [{ type: "text", text: sectors.formatSectorMarkdown(detail) }] });
    }

    if (toolName === "amber_compare_companies") {
      const rawTickers = parseTickerListInput(args.tickers ?? args.symbols);
      if (!rawTickers || rawTickers.length < 2 || rawTickers.length > MAX_COMPARE_TICKERS) {
        return rpcError(id, -32602, `Provide 2 to ${MAX_COMPARE_TICKERS} ticker symbols.`);
      }
      const [{ getFundamentalsIndex }, { canonicalComparisonSlug, toComparisonEntry }] = await Promise.all([
        import("@/data/repository"),
        import("@/lib/compare"),
      ]);
      const entries = await getFundamentalsIndex();
      const byTicker = new Map(entries.map((entry) => [entry.ticker, entry]));
      const resolvedTickers: string[] = [];
      const missing: string[] = [];
      for (const rawItem of rawTickers) {
        const resolved = resolveTickerFromIndex(rawItem, entries);
        if (resolved && byTicker.has(resolved)) {
          resolvedTickers.push(resolved);
        } else {
          missing.push(normalizeTickerSymbol(rawItem) || rawItem);
        }
      }
      if (missing.length) {
        return rpcOk(id, {
          isError: true,
          content: [{ type: "text", text: `Ticker coverage unavailable for ${missing.join(", ")}.` }],
        });
      }
      const tickers = Array.from(new Set(resolvedTickers));
      if (tickers.length < 2) {
        return rpcError(id, -32602, `Provide 2 to ${MAX_COMPARE_TICKERS} distinct ticker symbols.`);
      }
      const matched = tickers.map((ticker) => toComparisonEntry(byTicker.get(ticker)!));
      const compareUrl = `${SITE_URL}/compare/${canonicalComparisonSlug(tickers)}`;

      return rpcOk(id, {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                compare_url: compareUrl,
                companies: matched.map((c) => ({
                  ticker: c.ticker,
                  name: c.name,
                  sector: c.sector,
                  market_cap_m: Math.round(c.marketCap),
                  true_fcf_margin_pct: c.trueFcfMargin,
                  sbc_pct_revenue: c.sbcPctRevenue === null ? null : Number(c.sbcPctRevenue.toFixed(2)),
                  net_dilution_4y_cagr_pct: Number(c.netDilutionCagr.toFixed(2)),
                  implied_10y_revenue_cagr_pct: c.impliedCagr !== null ? Number(c.impliedCagr.toFixed(2)) : null,
                  url: `${SITE_URL}/t/${c.ticker}`,
                })),
              },
              null,
              2
            ),
          },
        ],
      });
    }

    if (toolName === "amber_get_recent_signals") {
      const rawTicker = args.ticker ?? args.symbol;
      const normalizedTicker = normalizeTickerSymbol(rawTicker);
      const type = args.type ?? "all";
      const limit = parseWholeNumberArg(args.limit, 10, 1, 25);
      const [{ getFundamentalsIndex }, { getPublicSignals, isPublicSignalType }, { formatInsiderName, formatInsiderTitle }] = await Promise.all([
        import("@/data/repository"),
        import("@/data/public-market"),
        import("@/lib/insider-format"),
      ]);
      if (!isPublicSignalType(type) || limit === null) {
        return rpcError(id, -32602, "Select all, diffs, or insiders and a whole-number limit between 1 and 25.");
      }
      const ticker = normalizedTicker
        ? resolveTickerFromIndex(rawTicker, await getFundamentalsIndex()) ?? normalizedTicker
        : undefined;
      const { diffs, buys } = await getPublicSignals({ ticker, type, limit });

      return rpcOk(id, {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                feed_url: `${SITE_URL}/feed`,
                filing_diffs: diffs.map((d) => ({
                  id: d.id,
                  ticker: d.ticker,
                  filing_type: d.filingType,
                  filing_date: d.filingDate,
                  materiality: d.materiality,
                  headline: d.headline,
                  summary: d.summary,
                  url: `${SITE_URL}/filings/${encodeURIComponent(d.id)}`,
                })),
                insider_buys: buys.map((i) => ({
                    ticker: i.ticker,
                    filing_date: i.filingDate,
                    insider_name: formatInsiderName(i.insiderName),
                    insider_title: formatInsiderTitle(i.insiderTitle),
                    total_value_m: i.totalValue,
                    url: `${SITE_URL}/t/${i.ticker}?tab=insiders`,
                  })),
              },
              null,
              2
            ),
          },
        ],
      });
    }

    return rpcError(id, -32601, `Unknown tool: ${toolName}`);
  }

  console.warn("[amber-mcp] Unsupported method:", { method: method.slice(0, 64), client });
  return rpcError(id, -32601, `Method not found: ${method}`);
}
