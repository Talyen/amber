# Show HN launch draft

## Submission

- **Title:** `Show HN: Amber - Free SEC EDGAR True FCF, SBC dilution, 10-K diffs, and keyless MCP`
- **URL:** `https://amberstocks.com`

## First comment (post immediately after submitting)

Hi HN,

I built Amber (https://amberstocks.com) to answer a few questions I kept recalculating by hand whenever I looked at a public company:

1. **What is Free Cash Flow after stock-based compensation?** Headline FCF treats SBC as free because it is noncash, even though equity grants dilute shareholders or require buybacks to offset. Amber pulls SEC EDGAR XBRL filings across 700+ Nasdaq and NYSE companies and computes True FCF (OCF minus CapEx minus SBC) alongside the 4-year diluted share count trend. For example, in our latest SEC snapshot, Snowflake's SBC is 30.2% of revenue (pulling True FCF margin to -8.2%), and CrowdStrike's SBC is 23.1% of revenue (pulling True FCF margin to 6.7%).
2. **What growth rate is the current price implying?** Every non-financial company page includes a client-side Reverse DCF solver showing the 10-year revenue CAGR priced into the current enterprise value, plus a 5x5 sensitivity matrix and sector-native views (P/TBV and ROTCE for banks/insurers, P/FFO for REITs).
3. **What actually changed in the latest 10-K or 10-Q?** A nightly GitHub Actions pipeline diffs Risk Factors and MD&A prose against the prior filing and pairs those diffs with Form 8-K events and Form 4 open-market insider purchases. There are zero live LLM calls on user page loads.

Because I also use AI assistants and scripts for research, everything is exposed without an API key or sign-in:

- **Streamable HTTP MCP server:** `https://amberstocks.com/api/mcp` (listed on the Official MCP Registry as `com.amberstocks/amber-finance`; works in Claude Desktop, Cursor, and Claude Code with no auth)
- **REST & CSV API:** `https://amberstocks.com/api/v1/t/NVDA` and `https://amberstocks.com/api/v1/screener?format=csv` (works directly in Google Sheets via `=IMPORTDATA(...)`)
- **Python client:** `pip install amber-finance`
- **Source code & valuation research:** https://github.com/Talyen/amber

A few things I would love feedback on:

- Where the XBRL parser still misses edge cases (we track issuer-specific filing supplements in `src/data/filing-supplements.ts` when SEC Company Facts omits a line item)
- Whether the Reverse DCF defaults and bank/REIT guardrails match how you think about valuation
- Which MCP tools or CSV columns would make this more useful in your own workflow

Happy to answer questions on the EDGAR ingestion pipeline, the valuation backtests, or the Next.js/Neon setup.
