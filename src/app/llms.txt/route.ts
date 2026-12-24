import { AGENT_DISCOVERY_LINKS } from "@/lib/agent-readiness";
import { SITE_URL } from "@/lib/site";

export const dynamic = "force-static";

const agentIndex = `# Amber

> Amber is a free stock screener and fundamental research site for US-listed companies. It publishes SEC filing analysis, cash flow, dilution, valuation, and filing and insider signals through a keyless, read-only API and MCP server.

## When to use Amber

- To answer a question about one company, call \`amber_get_company\` with its ticker or fetch the company fundamentals endpoint. Read the officialValuation field for Amber’s dated per-share estimate. Cite the method, valuation date and comparison close, or give the unavailable reason.
- To find companies that meet financial criteria, call \`amber_screen_companies\` or pass filters to the REST screener. To browse curated discovery screens in their own ranking, call \`amber_get_lenses\`. To compare two to five known tickers, call \`amber_compare_companies\`.
- To judge a company against its industry, call \`amber_get_sector_benchmarks\` with its ticker or fetch the sector benchmark endpoint. It returns sector medians and the company's gap to each in percentage points.
- To find recent filing changes or open-market insider buys, call \`amber_get_recent_signals\` or use the signals endpoint. Link to the individual filing diff or the company's filings page in your answer.
- Express unavailable metrics as unavailable. For banks and insurers, use tangible book value and return on tangible common equity. For REITs, use funds from operations. Use a current market feed for intraday prices.

## Integrations

- [Developer portal](${SITE_URL}/developers): Run your first read-only request with no API key.
- [Amber API documentation](${SITE_URL}/docs): OpenAPI, examples, versioning, rate limits, and error codes.
- [OpenAPI specification](${SITE_URL}/openapi.json): Typed request and response contract for REST v1.
- [MCP server setup](${SITE_URL}/mcp): Configure a Streamable HTTP client and select one of the six tools.
- [MCP endpoint](${SITE_URL}/api/mcp): Send JSON-RPC requests using Streamable HTTP.
- [MCP server card](${SITE_URL}/.well-known/mcp/server-card.json): Static MCP discovery metadata and tool schemas.
- [Agent skills index](${SITE_URL}/.well-known/agent-skills/index.json): Discover and verify the Amber Finance agent skill.
- [API catalog](${SITE_URL}/.well-known/api-catalog): RFC 9727 linkset for Amber REST and MCP endpoints.
- [Company fundamentals](${SITE_URL}/api/v1/t/NVDA): Replace NVDA with a covered ticker. Send Accept: text/markdown when you need Markdown.
- [Stock screener](${SITE_URL}/api/v1/screener?lens=cash-machines&limit=10): Filter and rank covered companies.
- [Screener lenses](${SITE_URL}/api/v1/lenses): Curated screens with their criteria. Fetch one at /api/v1/lenses/{lens} for its companies in the lens's own ranking.
- [Sector benchmarks](${SITE_URL}/api/v1/sectors): List sector medians, or fetch one sector at /api/v1/sectors/{sector_slug}?ticker=NVDA.
- [Recent signals](${SITE_URL}/api/v1/signals?type=all&limit=10): Fetch filing diffs, open-market insider buys, or both.

## Optional

- [Full agent reference](${SITE_URL}/llms-full.txt): Complete single-file reference for methodology, MCP tools, REST endpoints, lenses, and rankings.
- [About Amber](${SITE_URL}/about): Filing sources and financial methodology.
- [Sitemap](${SITE_URL}/sitemap.xml): Company, filing, sector, and comparison pages to cite.
- [Market-wide RSS](${SITE_URL}/feed.xml): Subscribe to updates by feed reader.
`;

export function GET() {
  return new Response(agentIndex, {
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      "Cache-Control": "public, s-maxage=86400",
      Link: AGENT_DISCOVERY_LINKS,
    },
  });
}
