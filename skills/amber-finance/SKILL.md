---
name: amber-finance
description: Research US public companies with Amber's SEC filing changes, insider buys, True FCF, stock-based compensation, share dilution, Reverse DCF, and 5-year official valuations. Use for ticker research, screening, comparisons, sector benchmarks, and sourcing recent company signals.
---

# Amber Finance

Use the public Streamable HTTP MCP server at `https://amberstocks.com/api/mcp`. The six read-only tools take no credentials. When MCP is unavailable, use the [REST API documentation](https://amberstocks.com/docs) and [OpenAPI specification](https://amberstocks.com/openapi.json).

## Tools and endpoints

| Task | MCP tool | REST alternative |
| --- | --- | --- |
| Research one ticker | `amber_get_company` with `ticker` | `GET /api/v1/t/NVDA` (append `?format=markdown` for Markdown) |
| Screen for a theme or threshold | `amber_screen_companies` with any of `lens` (`cash-machines`, `buyback-cannibals`, `underpriced`, `rule-of-40`, `hidden-dilution`, `insider-buys`, `material-events`), `sector`, `minTrueFcfMargin`, `maxSbcPct`, `maxImpliedCagr`, `maxDilution`, `minMarketCapB`, and `limit` (1 to 50, default 15) | `GET /api/v1/screener?lens=hidden-dilution&limit=10` |
| Browse curated discovery lenses | `amber_get_lenses` with optional `lens` slug and `limit` (1 to 50, default 15); omit `lens` to list all curated lenses | `GET /api/v1/lenses` or `GET /api/v1/lenses/hidden-dilution` |
| Compare two to five tickers | `amber_compare_companies` with `tickers` (2 to 5 distinct symbols) | Fetch each company endpoint and cite the canonical comparison if available |
| Compare a company with its sector | `amber_get_sector_benchmarks` with `ticker` and optional `sector`; omit both to list sectors | `GET /api/v1/sectors/semiconductors?ticker=NVDA` |
| Find recent 10-K/10-Q diffs, 8-K events, or Form 4 buys | `amber_get_recent_signals` with optional `ticker`, `type` (`diffs` for 10-K/10-Q/8-K filings, `insiders`, or `all`), and `limit` (1 to 25 per category, default 10) | `GET /api/v1/signals?ticker=NVDA&type=diffs&limit=5` |

## Reporting and caveats

- **Cite canonical Amber links** returned in the result: prefer the SBC detail page for True FCF and dilution, the valuation page for Reverse DCF and official valuations, and individual filing links for disclosure changes.
- **Attribute dates and units.** Include `price_as_of` for price-dependent conclusions and the financial period and latest filing date for fundamentals. Monetary fields ending in `_m` are USD millions. Amber refreshes after each US trading day; use a live quote feed if the user needs intraday prices.
- **Read `officialValuation` accurately.** Check `officialValuation.status` first. When valued, report the fair value, five-year target, entry ceiling, method, valuation date and comparison close. When unavailable, state the returned `reason` rather than guessing.
- **Keep valuation lenses distinct.** True FCF is operating cash flow minus capex and reported stock-based compensation. Share dilution separately tracks the change in diluted shares. Reverse DCF estimates the 10-year revenue growth implied by the quoted price and baseline assumptions, which is separate from `officialValuation`.
- **Respect sector guardrails and missing values.** For banks and insurers, use Tangible Book Value (P/TBV) and ROTCE/ROE rather than industrial FCF. For REITs, use Funds From Operations (P/FFO and FFO/share). Preserve missing values as unavailable (never substitute zero) and consult the underlying SEC filing when the answer depends on exact wording.
