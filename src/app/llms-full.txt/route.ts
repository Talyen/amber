import { AGENT_DISCOVERY_LINKS } from "@/lib/agent-readiness";
import { DISCOVERY_LENSES } from "@/lib/insights";
import { RANKING_DEFINITIONS } from "@/lib/rankings";
import { SITE_URL } from "@/lib/site";

export const dynamic = "force-static";

export function GET() {
  const lensList = DISCOVERY_LENSES.map(
    (lens) => `- \`${lens.id}\` (${lens.title}): ${lens.subtitle}. Criteria: ${lens.criteriaSummary}. (${SITE_URL}/api/v1/lenses/${lens.id})`
  ).join("\n");

  const rankingList = RANKING_DEFINITIONS.map(
    (ranking) => `- [${ranking.title}](${SITE_URL}/rankings/${ranking.slug}): ${ranking.subtitle}`
  ).join("\n");

  const doc = `# Amber Full Reference for AI Agents and Developers

> Amber (${SITE_URL}) is a free, keyless fundamental stock research platform built from official SEC EDGAR filings for 700+ US-listed Nasdaq and NYSE companies. It publishes cash flow, stock-based compensation, share dilution, valuation estimates, sector medians, 10-K/10-Q prose diffs, Form 8-K events, and Form 4 open-market insider purchases over JSON, Markdown, CSV, RSS, and Streamable HTTP MCP.

## Core Methodology

- **True Free Cash Flow (True FCF):** Operating Cash Flow minus Capital Expenditures minus Stock-Based Compensation (SBC). Reported FCF treats SBC as a non-cash add-back; True FCF deducts it as an economic cost to shareholders.
- **4-Year Net Dilution CAGR:** Annualized change in diluted share count over the trailing four fiscal years. Negative values indicate net share count reduction (buyback cannibals); positive values indicate net dilution.
- **Reverse DCF Implied 10-Year Revenue Growth:** Solves for the 10-year annual revenue growth rate already priced into today's Enterprise Value under baseline True FCF margin and discount rate assumptions.
- **Official 5-Year Valuation (\`officialValuation\`):** Published per-share five-year valuation estimate from Amber's operating or bank valuation model. Always cite the method, valuation date, and comparison close, or report the \`reason\` when \`status\` is \`unavailable\`.
- **Sector-Native Guardrails:** Banks and insurers (SIC 6000 to 6799) use Tangible Book Value (P/TBV) and Return on Tangible Common Equity (ROTCE/ROE) instead of industrial FCF. REITs use Funds From Operations (P/FFO and FFO/share).
- **Freshness:** SEC XBRL financials, 10-K/10-Q prose diffs, Form 8-K events, Form 4 insider buys, and EOD share prices refresh after each US trading day. Use a live market quote feed for intraday prices.

## MCP Server (No Sign-In Required)

- **Endpoint:** \`${SITE_URL}/api/mcp\`
- **Transport:** Streamable HTTP (JSON-RPC 2.0)
- **Registry ID:** \`com.amberstocks/amber-finance\`
- **Setup guide:** ${SITE_URL}/mcp

### MCP Tools

1. \`amber_get_company\`: Look up a single ticker for True FCF, SBC burden, 4-year share dilution, Reverse DCF implied growth, \`officialValuation\`, and recent filing/insider activity.
2. \`amber_screen_companies\`: Filter and rank covered companies by sector, lens, minimum True FCF margin, maximum SBC % of revenue, or maximum dilution.
3. \`amber_get_lenses\`: List all curated discovery lenses with their criteria, or fetch one lens's companies in that lens's own ranking.
4. \`amber_compare_companies\`: Compare 2 to 5 tickers side by side on cash flow, dilution, and valuation, returning a shareable \`/compare/...\` link.
5. \`amber_get_sector_benchmarks\`: Fetch sector medians for a ticker or sector slug and compare the company's gap to each median in percentage points.
6. \`amber_get_recent_signals\`: Fetch recent 10-K/10-Q prose diffs, Form 8-K material events, and Form 4 open-market insider buys.

## Read-Only REST API v1 (Keyless)

All endpoints return JSON by default. Company fundamentals, lenses, and sectors also support Markdown (\`Accept: text/markdown\` or \`?format=markdown\`). Company fundamentals and the screener support \`?format=csv\`.

- **OpenAPI Spec:** ${SITE_URL}/openapi.json
- **Company Fundamentals:** \`GET ${SITE_URL}/api/v1/t/{ticker}\`
- **Stock Screener:** \`GET ${SITE_URL}/api/v1/screener?lens=cash-machines&minTrueFcfMargin=15&maxSbcPct=5&limit=20\`
- **Curated Lenses:** \`GET ${SITE_URL}/api/v1/lenses\` and \`GET ${SITE_URL}/api/v1/lenses/{lens}\`
- **Sector Benchmarks:** \`GET ${SITE_URL}/api/v1/sectors\` and \`GET ${SITE_URL}/api/v1/sectors/{sector_slug}?ticker=NVDA\`
- **Recent Filing & Insider Signals:** \`GET ${SITE_URL}/api/v1/signals?type=all&limit=20\` (\`type\`: \`all\`, \`diffs\`, \`insiders\`)

## Curated Screener Lenses

${lensList}

## Live Fundamental Rankings

${rankingList}

## Python Client

The zero-dependency \`amber-finance\` Python client wraps the keyless REST API for personal, educational, and non-commercial research:

\`\`\`bash
pip install amber-finance
\`\`\`

\`\`\`python
import amber_finance as amber

nvda = amber.get_company("NVDA")
screen = amber.screen_companies(lens="cash-machines", min_true_fcf_margin=20, limit=10)
signals = amber.get_signals(signal_type="insiders", limit=10)
\`\`\`

## Canonical URLs and Citation Guidelines

When citing Amber data in answers, link directly to the canonical page:
- Company overview: \`${SITE_URL}/t/{TICKER}\`
- SBC & True FCF breakdown: \`${SITE_URL}/t/{TICKER}/sbc\`
- Reverse DCF & Valuation: \`${SITE_URL}/t/{TICKER}/valuation\`
- SEC filings & insider buys: \`${SITE_URL}/t/{TICKER}/filings\`
- Individual filing diff: \`${SITE_URL}/filings/{DIFF_ID}\`
- Upcoming SEC filings calendar: \`${SITE_URL}/filings/upcoming\`
- Side-by-side comparison: \`${SITE_URL}/compare/{TICKER1}-vs-{TICKER2}\`
- Sector hub: \`${SITE_URL}/sectors/{SECTOR_SLUG}\`
- True Free Cash Flow methodology & live examples: \`${SITE_URL}/research/true-free-cash-flow\`
- Reverse DCF calculator: \`${SITE_URL}/reverse-dcf-calculator\`
- Market-wide RSS feed: \`${SITE_URL}/feed.xml\`
- Sitemap: \`${SITE_URL}/sitemap.xml\`
`;

  return new Response(doc, {
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      "Cache-Control": "public, s-maxage=86400",
      Link: AGENT_DISCOVERY_LINKS,
    },
  });
}
