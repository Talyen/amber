# Amber Post-Launch Plan

A sequenced, high-leverage checklist for taking Amber from domain purchase through compounding organic and agentic traffic without paid acquisition.

---

## Phase 0 - Domain Cutover & Production Readiness (Day 0)

- [x] **Connect custom domain in Vercel (`talyen-s-projects/amber`)**
  - Pick a short, memorable domain that reads cleanly as a chart watermark (`amberstocks.com`, with `www.amberstocks.com` 308-redirecting to apex).
  - Set `NEXT_PUBLIC_SITE_URL=https://amberstocks.com` in Vercel Production environment variables. This automatically updates `SITE_URL` and `SITE_HOST` across all chart watermarks, embeds, `robots.txt`, `sitemap.xml`, `/llms.txt`, `/openapi.json`, `/api/mcp`, and OG images.
- [x] **Verify Resend sending domain & alerts**
  - Verify DNS records (CNAME + DKIM) for `alerts@amberstocks.com` in Resend.
  - Confirm `RESEND_API_KEY` and `ALERT_FROM_EMAIL` are set in both Vercel Production and GitHub Actions variables.
- [x] **Release & verify production**
  - Run `pnpm lint && pnpm typecheck && pnpm test`.
  - Run `pnpm release` (applies all reviewed SQL migrations including `0014_weekly_digest_subscribers.sql` and deploys to production).
  - Run `pnpm smoke:prod -- --vercel` and inspect Vercel runtime logs.
  - Spot-check live endpoints: `/sitemap.xml`, `/robots.txt`, `/llms.txt`, `/openapi.json`, `/api/mcp`, `/feed.xml`, `/sectors/semiconductors`, `/embed/NVDA?chart=sankey`.

---

## Phase 1 - Search, AI Search (GEO) & Agentic Discovery (Week 1)

- [x] **Submit sitemaps to Search + AI Search indexes**
  - **Google Search Console:** Verify domain via DNS TXT record and submit `https://amberstocks.com/sitemap.xml` (1,527 pages discovered).
  - **Bing Webmaster Tools:** Verify domain and submit `sitemap.xml` (~1,500 URLs discovered).
- [x] **Run an Agent-Readiness Audit**
  - November 27, 2026: 100/100 on [Is Agentic](https://is-agentic.com/scan/amberstocks.com), with all eight essential checks passing. The NVDA page advertises its Markdown alternate in the HTTP Link header. Search visibility for Amber’s brand, docs, and MCP remains a follow-up.
  - Run `npx is-agentic amberstocks.com` after deploy to get a 0–100 agent-readiness score and fix any remaining `essential` or `recommended` issues.
  - Verify `curl 'https://amberstocks.com/api/public/t/NVDA?format=markdown'` returns Markdown with canonical Amber links and that the ticker page advertises this URL as an alternate.
- [ ] **Register Amber's public MCP server (`/api/mcp`)**
  - [x] Version 1.0.0 is listed as `com.amberstocks/amber-finance` in the [Official MCP Registry](https://registry.modelcontextprotocol.io/?q=com.amberstocks%2Famber-finance).
  - [x] [Glama lists Amber Finance](https://glama.ai/mcp/connectors/com.amberstocks/amber-finance) with the correct production endpoint.
  - [ ] Smithery search showed no listing. Smithery retired its self-service publishing tools. A listing request was sent to Arcade developer support on November 27, 2026. [Smithery update](https://www.smithery.ai/future)
  - [ ] PulseMCP search showed no listing. PulseMCP has paused submissions and says it will pick up Official MCP Registry entries when ingestion resumes. [PulseMCP submission status](https://www.pulsemcp.com/submit)
- [x] **Verify MCP client connections**
  - **Claude Desktop** passed on November 27, 2026. All four tools ran in the signed-in app and returned clickable canonical Amber links for [company lookup](https://amberstocks.com/t/NVDA), [screening](https://amberstocks.com/t/AAPL), [comparison](https://amberstocks.com/compare/NVDA-vs-MSFT), and [recent signals](https://amberstocks.com/feed).
  - **Antigravity CLI** passed on November 27, 2026. All four calls returned canonical Amber links.
  - **Cursor** is skipped.
  - See the [client setup notes](MCP_DISTRIBUTION.md) and [registry manifest](../server.json).
- [x] **Publish a lightweight `amber-finance` Agent Skill (`SKILL.md`)**
  - [Published skill](../skills/amber-finance/SKILL.md) in the public repository. It points agents to the MCP server and `/api/public/*` endpoints and asks them to cite canonical Amber links.

---

## Phase 2 - On-Site Research Stories

Publish data-backed stories on Amber Research (`/research`) to deepen organic search and AI discovery around Amber's core screens and charts.

- [x] **Published stories on Amber Research**
  - [What happens to free cash flow after stock comp at three software giants?](https://amberstocks.com/research/hidden-dilution) ([draft from the November 27 screen](launch/hidden-dilution.md))
  - [The buyback cannibals shrinking their share counts fastest](https://amberstocks.com/research/buyback-cannibals) ([draft](launch/buyback-cannibals.md))
  - [What 10-year revenue growth is actually priced into Big Tech right now?](https://amberstocks.com/research/big-tech-reverse-dcf) ([draft from December 18 closes](launch/big-tech-reverse-dcf.md))
  - [Semiconductors 2x2 map: True FCF margin vs. priced-in growth](https://amberstocks.com/research/semiconductors-2x2) ([draft from December 18 closes](launch/semiconductors-2x2.md))

---

## Phase 3 - Retention & Measurement (Months 1–3)

- [x] **Wire the Sunday Signal Weekly Digest sender**
  - Migration 0017 is live. Resend accepted the GitHub Actions test issue, and the production signup, confirmation, and one-click unsubscribe passed with Resend’s simulator.
- [ ] **Track which organic and agentic loops actually drive repeat visits**
  - Anonymous aggregate counts of chart copies, downloads, iframe copies, and embed clicks by route and referral group are live. Use `pnpm analytics:report 14` to review them. Landing and page-view recording was removed on December 7, 2026 to stop per-page-view database writes, so page views, unique visitors and repeat visits all need separate measurement.
  - [x] Since December 17, 2026, `api_usage_counts` records daily public REST API and MCP requests by operation, client family and outcome after each response is sent. `pnpm analytics:report` prints them below the chart counts.
  - [x] `pnpm analytics:report` also lists daily new accounts, Sunday Signal requests and confirmations, and community Arena entries from their own tables. On December 19, 2026 MCP usage was active (~873 `initialize`, ~503 `tools/list`, plus initial `amber_get_sector_benchmarks`, `amber_get_company`, and `amber_get_recent_signals` calls) alongside REST usage (`company`, `screener`, `signals`, `sectors` including `amber_python` and `cursor`), while sign-ups remained at zero; expanded `<RssFeedBanner />` (Sunday Signal + RSS) to `/research`, `/research/weekly`, `/research/weekly/[week]`, and `/filings/upcoming`, added inline `<TickerAlertBanner />` (ticker-specific 10-K/10-Q email alerts + per-ticker RSS) to `/t/[ticker]`, `/t/[ticker]/sbc`, `/t/[ticker]/valuation`, `/t/[ticker]/filings`, and `/t/[ticker]/insiders`, added high-intent sign-in and save prompts in `/portfolio` and `ScenarioBuilder`, surfaced live saved-thesis vs. actuals checks in `ScenarioBuilder` and per-ticker filing alert emails, and expanded `/api/mcp` to v1.1.0 with `amber_get_lenses` and standard read-only tool annotations.
  - [x] Audited valuation coverage on `origin/valuation-data:latest.json` (427 operating valued, 2 bank valued, 322 operating withheld, 6 bank unavailable): top withheld mega-caps are governed by deliberate filing safeguards (`JPM`/`WFC` omit `us-gaap` other intangibles, `BAC`/`WTFC` omit `us-gaap` preferred stock, `IBM` omits `OperatingIncomeLoss`, `V` has multi-class shares, `SYY` reorganized to holding-company CIK `0002134688`). Added balance-sheet common-equity reconciliation for preferred stock (and finite + indefinite intangibles fallback) in `scripts/valuation-bank-packet.py` so `BAC` and `WTFC` qualify on the next valuation refresh without weakening safeguards.
  - [x] Fixed MCP `resources/list`, `resources/templates/list`, and `prompts/list` discovery responses in `/api/mcp` (eliminating `client_error` noise from Claude and MCP scanners), added an MCP funnel-by-client table to `pnpm analytics:report`, and expanded `amber-finance` to `0.2.0` (`get_lenses`, `get_sectors`, CSV screener export, and updated PyPI install docs).
  - [x] Vercel Web Analytics has loaded in the root layout since December 14, 2026. It records page views without writing to Neon, so its dashboard covers top landing routes (`/t/[ticker]/sbc` vs. `/valuation` vs. `/sectors/*` vs. `/lenses/*` vs. `/compare/*`) and referral traffic from AI search engines (`chatgpt.com`, `perplexity.ai`, `claude.ai`, `gemini.google.com`).
  - Remaining:
    - Chart copy/download and embed click rates relative to page views (combine `pnpm analytics:report` counts with dashboard views).

---

## Phase 4 - Next-Wave Product & Agentic Expansion (Months 3–6)

Double down based on real traffic data from Phase 3:

- [x] **Sector-level Markdown:** `/api/v1/sectors` and `/api/v1/sectors/{slug}` return JSON or Markdown, and each sector page advertises its Markdown alternate.
- [x] **Lens-level Markdown:** `/api/v1/lenses` and `/api/v1/lenses/{lens}` return JSON or Markdown in each lens's own ranking, and each lens page advertises its Markdown alternate.
- [x] **Per-sector JSON benchmarks:** `/api/v1/sectors/{slug}?ticker=NVDA` and the `amber_get_sector_benchmarks` MCP tool return the sector medians and the company's gap to each, answering *"How does NVDA's True FCF margin compare to the semiconductor sector median?"* directly.
- [x] **Full agent reference (`/llms-full.txt`):** Single-file Markdown reference covering methodology, MCP tools, REST endpoints, lenses, rankings, and the Python client, linked from `/llms.txt`.
- [x] **Automated IndexNow & sitemap tightening:** Nightly `ingest-filings.yml` pings IndexNow (`pnpm ping:indexnow`) for fresh filing diffs, updated tickers, and rankings; `sitemap.ts` focuses wedge sub-routes on the top 150 issuers with real `lastModified` dates, and ticker/filing pages emit route-specific structured data.
- [x] **Publish `amber-finance` to PyPI:** Published `amber-finance` 0.1.0 at https://pypi.org/project/amber-finance/ via PyPI Trusted Publishing (`.github/workflows/publish-python-client.yml`, tag `python-v0.1.0`, `pypi` environment).
- [x] **Sortable Sector Hub tables + custom 2×2 axis toggle:** `/sectors/[slug]` supports switching the 2×2 quadrant between *True FCF vs. Priced-In Growth* and *Revenue Growth vs. SBC %*, sorting the sector table by any column, and emitting sector-benchmark `FAQPage` JSON-LD.
- [x] **Evergreen SEC Filings Calendar & True FCF explainer:** Added `/filings/upcoming` (45-day projected 10-K/10-Q calendar) and `/research/true-free-cash-flow` (live SEC EDGAR examples and methodology) with structured data and nightly IndexNow pings.
- [ ] **Monetization checkpoint (only after organic pull is proven):** Keep core company pages, embeds, and read-only agent APIs free forever (they are your distribution engine). If revenue is desired later, gate only power-user workflows (unlimited real-time alerts, bulk CSV exports, custom multi-portfolio tracking, or higher-rate commercial API tiers).
