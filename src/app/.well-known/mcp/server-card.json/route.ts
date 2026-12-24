import { NextResponse } from "next/server";
import { MCP_PROTOCOL_VERSION, MCP_SERVER_VERSION, MCP_TOOLS } from "@/lib/mcp-metadata";
import { SITE_URL } from "@/lib/site";

export const dynamic = "force-static";

const serverCard = {
  $schema: "https://static.modelcontextprotocol.io/schemas/mcp-server-card/v1.json",
  version: "1.0",
  protocolVersion: MCP_PROTOCOL_VERSION,
  serverInfo: {
    name: "com.amberstocks/amber-finance",
    title: "Amber Finance",
    version: MCP_SERVER_VERSION,
  },
  description: "SEC filings, stock-based compensation, cash flow, and valuation data for US companies.",
  documentationUrl: `${SITE_URL}/mcp`,
  repository: "https://github.com/Talyen/amber",
  transport: {
    type: "streamable-http",
    endpoint: `${SITE_URL}/api/mcp`,
  },
  authentication: {
    required: false,
  },
  capabilities: {
    tools: {},
  },
  tools: MCP_TOOLS,
};

export function GET() {
  return NextResponse.json(serverCard, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "public, s-maxage=86400",
    },
  });
}
