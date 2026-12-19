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

## Phase 2 - Content & Community Distribution Loops (Weeks 1–4)

Lead with *data insights*, never *"check out my app."* Let the watermarked charts and interactive links do the selling.

- [ ] **Launch 3–4 data-backed breakdowns using Amber visuals**
  - Two stories on Amber Research
    - [What happens to free cash flow after stock comp at three software giants?](https://amberstocks.com/research/hidden-dilution)
      - [Draft and chart from the November 27 screen](launch/hidden-dilution.md).
    - [The buyback cannibals shrinking their share counts fastest](https://amberstocks.com/research/buyback-cannibals)
  - Post genuinely useful analyses to `r/ValueInvesting`, `r/SecurityAnalysis`, and X (FinTwit) using 1-click copied Amber PNGs:
    1. *"The 10 Mega-Caps Where Stock-Based Compensation Eats the Most Free Cash Flow"* (using `/lenses/hidden-dilution` Top 10 PNG + link).
    2. *"What 10-Year Revenue Growth Is Actually Priced Into Big Tech Right Now?"* (using Reverse DCF cards + `/compare/NVDA-vs-MSFT-vs-AAPL-vs-GOOGL-vs-META`; [draft from December 18 closes](launch/big-tech-reverse-dcf.md)).
    3. *"Semiconductors 2×2 Map: True FCF Margin vs. Priced-In Growth"* (using `/sectors/semiconductors` quadrant PNG; [draft from December 18 closes](launch/semiconductors-2x2.md)).
    4. *"The buyback cannibals shrinking their share counts fastest"* (using the [research chart](https://amberstocks.com/research/buyback-cannibals.png)).
- [ ] **Seed RSS feeds into investing communities** ([outreach template](launch/outreach-templates.md))
  - Share `https://amberstocks.com/feed.xml` (high-signal SEC 10-K/10-Q diffs + $500K+ open-market Form 4 buys) with investing Discord admins and Slack groups looking for a free, noise-free filings bot feed.
- [ ] **Creator & Substack outreach (20–30 mid-sized fundamental writers)** ([outreach template](launch/outreach-templates.md))
  - Reach out to independent Substack and YouTube analysts who regularly discuss SBC, buybacks, and Reverse DCFs.
  - Highlight the 1-click **Copy PNG** and live **`<iframe>` Embed** on Revenue Sankeys, True FCF bridges, and Sector 2×2 maps with zero paywall, automatic SEC attribution.

---

## Phase 3 - Retention & Automated Flywheels (Months 1–3)

- [x] **Wire the Sunday Signal Weekly Digest sender**
  - Migration 0017 is live. Resend accepted the GitHub Actions test issue, and the production signup, confirmation, and one-click unsubscribe passed with Resend’s simulator.
- [ ] **Track which distribution loops actually drive repeat visits**
  - Anonymous aggregate counts of chart copies, downloads, iframe copies, and embed clicks by route and referral group are live. Use `pnpm analytics:report 14` to review them. Landing and page-view recording was removed on December 7, 2026 to stop per-page-view database writes, so page views, unique visitors and repeat visits all need separate measurement.
  - [x] Since December 17, 2026, `api_usage_counts` records daily public REST API and MCP requests by operation, client family and outcome after each response is sent. `pnpm analytics:report` prints them below the chart counts.
  - [x] `pnpm analytics:report` also lists daily new accounts, Sunday Signal requests and confirmations, and community Arena entries from their own tables. On December 19, 2026 MCP usage was active (~850+ `initialize` and ~490+ `tools/list` calls across `node`, `python`, `claude`, `browser`, `curl`, and other clients), while sign-ups remained at zero; expanded `<RssFeedBanner />` (Sunday Signal + RSS) from `/feed` to `/research`, `/research/weekly`, `/research/weekly/[week]`, and `/filings/upcoming`.
  - [x] Vercel Web Analytics has loaded in the root layout since December 14, 2026. It records page views without writing to Neon, so its dashboard covers top landing routes (`/t/[ticker]/sbc` vs. `/valuation` vs. `/sectors/*` vs. `/lenses/*` vs. `/compare/*`) and referral traffic from AI search engines (`chatgpt.com`, `perplexity.ai`, `claude.ai`, `gemini.google.com`).
  - Remaining:
    - Chart copy/download and embed click rates relative to page views (combine `pnpm analytics:report` counts with dashboard views).
- [ ] **Optional low-maintenance automated social signal bot**
  - Reuse the nightly EDGAR pipeline to post 1–2 high-signal cards per day (strictly filtered for mega-cap 10-K/10-Q prose diffs or $1M+ C-suite Form 4 buys, never boilerplate 8-Ks) linking directly to `/filings/[id]` or `/t/[ticker]/valuation`.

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
