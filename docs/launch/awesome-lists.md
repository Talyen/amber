# Directory and awesome-list PR templates

Ready-to-submit entries for developer and AI-agent directories. Keep each entry factual, concise, and aligned with the target repository's contribution guidelines.

## 1. awesome-mcp-servers (Finance & Fintech section)

**Markdown line:**
```markdown
- [Amber Finance](https://amberstocks.com/mcp) - Keyless remote Streamable HTTP MCP server for SEC EDGAR fundamentals, stock-based compensation (SBC) adjusted True Free Cash Flow, 4-year share dilution, Reverse DCF implied growth, 10-K/10-Q prose diffs, and Form 4 insider buys across 700+ US public companies. ([Source](https://github.com/Talyen/amber))
```

**PR title:** `Add Amber Finance remote MCP server`

**PR description:**
```markdown
Adds [Amber Finance](https://amberstocks.com/mcp), a free, keyless Streamable HTTP MCP server (`https://amberstocks.com/api/mcp`) backed by SEC EDGAR filings.

- Published on the Official MCP Registry (`com.amberstocks/amber-finance` v1.1.0)
- Read-only, no API key or sign-in required
- Tools: `amber_get_company`, `amber_screen_companies`, `amber_get_lenses`, `amber_compare_companies`, `amber_get_sector_benchmarks`, `amber_get_recent_signals`
- Source repository: https://github.com/Talyen/amber
```

## 2. public-apis (Finance section)

**Markdown table row:**
```markdown
| [Amber](https://amberstocks.com/docs) | SEC EDGAR fundamentals, SBC-adjusted True FCF, dilution, Reverse DCF, and insider trades (JSON, Markdown, CSV) | No | Yes | Yes |
```

**PR title:** `Add Amber Finance SEC EDGAR fundamental API`

**PR description:**
```markdown
Adds the keyless public REST API for [Amber](https://amberstocks.com/docs) (`https://amberstocks.com/api/v1/*`).

- Auth: No
- HTTPS: Yes
- CORS: Yes
- OpenAPI 3.1 spec: `https://amberstocks.com/openapi.json`
- Sample endpoint: `https://amberstocks.com/api/v1/t/NVDA`
```

## 3. awesome-quant / awesome-finance (Data Sources & APIs section)

**Markdown line:**
```markdown
- [Amber](https://amberstocks.com/developers) ([Python client](https://pypi.org/project/amber-finance/), [GitHub](https://github.com/Talyen/amber)) - Free SEC EDGAR fundamental API, CSV screener, and Python client covering True Free Cash Flow (OCF minus CapEx minus SBC), 4-year net dilution, Reverse DCF implied growth, and 10-K/10-Q filing diffs for 700+ US equities.
```
