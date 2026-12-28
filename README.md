# Amber

Free SEC EDGAR stock screener, stock-based compensation (SBC) analyzer, Reverse DCF calculator, keyless fundamental REST API, and finance MCP server for long-term investors. Live at [amberstocks.com](https://amberstocks.com).

See [Designing Amber](docs/DESIGN.md) for how we organize research, interactions and progressive disclosure, and [Weekly SEC Fundamental Snapshot](docs/WEEKLY_SNAPSHOT.md) for an auto-updated weekly table of top SBC burdens, share-count shrinkers, True FCF margins, and open-market Form 4 buys.

## Capabilities

- **Explore & Discovery Lenses (`/`):** Screen 700+ Nasdaq and NYSE companies by True Free Cash Flow margin, Stock-Based Compensation burden, 4-year net dilution, implied 10-year revenue growth, and curated lenses (Cash Machines, Buybacks, Underpriced, Rule of 40, High SBC, Insider Buys, Material Events) plus a composable screener drawer. The homepage renders the first 30 rows and full counts. Filtering, reordering or requesting more rows loads the screener fields from `/api/search-index/explore` on demand.
- **Company Workspace (`/t/[ticker]`):**
  - **True FCF & Dilution:** Isolates SBC from headline Free Cash Flow, tracks diluted share count expansion, and renders interactive revenue Sankeys, True FCF waterfalls, and Price vs. Fundamentals charts.
  - **Sector-Native Guardrails:** Surfaces Tangible Book Value (P/TBV) & ROTCE/ROE for banks and insurers, and Price/FFO & FFO/share for REITs.
  - **Valuation Studio (Reverse DCF & 5-Year Scenario Builder):** Real-time client-side Reverse DCF solver, 5×5 sensitivity matrix, multi-lens Scenario Builder (True FCF, EBIT, P/E), and account-synced Saved Theses with optional conviction notes.
  - **Filing Diff Radar & Insider Radar:** Structured 10-K/10-Q prose diffs, Form 8-K material events, and Form 4 open-market insider purchases with SEC accession attribution and email filing alerts.
- **Signal Feed (`/feed`):** Unified market intelligence stream combining prioritized 10-K/10-Q filing diffs, 8-K events, Form 4 insider buys and sells, and market or watchlist news, filterable to one ticker or your watchlist.
- **Compare Studio (`/compare`):** Side-by-side multi-company fundamental comparisons with indexed 5-year history charts and shareable URLs.
- **Portfolio Analyzer (`/portfolio`):** Weight- or dollar-based portfolio analysis showing aggregate priced-in growth, True FCF quality, SBC drag, sector concentration, and weighted expected returns from your Saved Theses. If the company list fails to load, retry to restore all holdings before editing. Brokerage imports flag rows with extra populated columns as invalid. Quote dollar amounts that contain commas.
- **Lenses, Sectors, Rankings & Research (`/lenses/[slug]`, `/sectors`, `/sectors/[slug]`, `/rankings`, `/rankings/[slug]`, `/research`, `/research/weekly`):** Shareable lens reports, sector benchmark hub and maps, nightly-updated rankings (SBC, buybacks, True FCF margin and yield, Rule of 40, Bank P/TBV, REIT P/FFO, insider buys), auto-generated weekly SEC and insider recaps, and data-backed research stories with exportable charts.
- **Calculators & Embeddable Widgets (`/reverse-dcf-calculator`, `/sbc-dilution-calculator`, `/fcf-yield-calculator`, `/rule-of-40-calculator`, `/widgets`):** Standalone interactive calculators pre-loaded with live SEC EDGAR data (supporting `?ticker=NVDA` deep links) plus a live iframe widget builder and dynamic SVG badges (`/api/badge/[ticker]`) for GitHub READMEs and blogs. Calculator links select any eligible preset and identify unavailable tickers before showing custom inputs. Reverse DCF and FCF Yield use market cap plus debt less cash for enterprise value.
- **Public API & MCP (`/docs`, `/developers`, `/mcp`, `examples/`):** Read-only JSON, Markdown, and CSV endpoints under `/api/v1/*` and `/api/public/*` for companies, the screener (`?format=csv` works directly with Google Sheets `=IMPORTDATA(...)`), lenses, sector benchmarks and signals, an OpenAPI spec, `/llms.txt` and `/llms-full.txt`, a no-sign-in MCP server at `/api/mcp`, runnable [API examples](examples/README.md), and a [Python client](clients/python/README.md). Company CSV and single-field exports leave implied growth blank when the solver only finds a bound. JSON retains the bound and its status in `metrics.reverse_dcf`. See [MCP distribution](docs/MCP_DISTRIBUTION.md) and the [Amber Finance skill](skills/amber-finance/SKILL.md).
- **Arena & Profiles (`/arena`, `/u/[handle]`):** Time-weighted monthly and yearly paper-portfolio leaderboards with server-locked entry prices, rebalance history, and strategy benchmark bots, plus public investor profiles.

## Stack

- **App & Hosting:** Next.js 15 (App Router, TypeScript) on Vercel
- **Database & Auth:** Neon Postgres (Drizzle ORM) + Better Auth
- **Styling & Visuals:** Tailwind CSS v4, custom precision SVG charts, `Inter` + `JetBrains Mono` (`tabular-nums`), adaptive light/dark tokens, 2× PNG card exports
- **Batch Pipeline:** Free SEC EDGAR XBRL, Form 4, Form 8-K, and 2-stage 10-K/10-Q prose diff pipelines run after each US trading day via GitHub Actions ([`.github/workflows/ingest-filings.yml`](.github/workflows/ingest-filings.yml)) - zero live LLM calls on user page loads

## Local Development

Use Node.js 24 and pnpm 11, matching CI. The app can run locally with bundled company data. For database-backed features such as sign-in, configure the relevant variables from [`.env.example`](.env.example) in `.env.local`.

```bash
pnpm install
pnpm dev
```

Open [http://localhost:3000](http://localhost:3000) to explore Amber locally.

Run the CI verification suite locally:

```bash
pnpm exec playwright install chromium
pnpm lint && pnpm typecheck && pnpm test && pnpm test:python && pnpm build:fixture && pnpm test:browser
```

`test:python` runs the valuation/filing-parser tests (which need Python 3.11 with `lxml`, `numpy`, `openpyxl`, `xlrd`) and the Python client tests in `clients/python/tests`.

This suite runs in CI on pull requests and pushes to `main`. Run the relevant parts locally before pushing directly to `main`.

`build:fixture` builds without `.env.local` database credentials, as CI does, so prerendered pages match the bundled data the browser tests serve.

Set `AMBER_TEST_POSTGRES_URL` to a disposable local Postgres server before running both test commands. `pnpm test` then includes concurrency, share repair and seeder replay. `pnpm test:browser` includes authenticated API and simulated Resend Sunday Signal tests (`AMBER_TEST_DIGEST_RESEND` defaults to `1` when `AMBER_TEST_POSTGRES_URL` is set; pass `AMBER_TEST_DIGEST_RESEND=0` to exercise the unconfigured-sender path).

## Company Coverage

The nightly job screens up to 900 Nasdaq and NYSE issuers from the SEC ticker directory, prioritizing tracked companies and using one listing per issuer:
- **Industrial / Tech / Consumer / Energy:** Requires recent USD financials, identifiable cash CapEx (including E&P oil & gas capital spending), shares outstanding, and a valid closing price.
- **Financials, Insurers & REITs (`SIC 6000–6799`):** Validated via stockholders' equity and net income, extracting preferred stock and Goodwill/Intangibles for Bank P/TBV & ROTCE on common equity (P/TBV is withheld when filings show preferred dividends without a usable balance) and Depreciation & Amortization for REIT FFO.
- Issuer-specific filing values missing from SEC Company Facts are recorded in [`src/data/filing-supplements.ts`](src/data/filing-supplements.ts) with their source and reporting period.

## Amber valuations

The company page, Underpriced screener, portfolio, comparison tools, and public APIs use one published five-year valuation per security. Each record identifies its method, valuation date, price basis, and source filing, or explains why a value is unavailable. User scenarios and reverse DCF have their own labels.

- [Valuation methods, coverage, refresh, recovery and rules for changing them](docs/OPERATING_VALUATION.md)
- [Research decision, evidence and historical limitations](docs/VALUATION_RESEARCH.md)
- [Restore the frozen research package](docs/VALUATION_RESEARCH_RECOVERY.md)
- [Prospective capture, replay commands and study index](research/valuation/README.md)

## Production Releases

`pnpm release` applies and verifies the reviewed SQL migrations in `drizzle/` using the linked Vercel project's production environment, then deploys Amber. Git pushes do not auto-deploy. On a fresh database, run a successful quote sync after `0012_company_quote_date.sql` before using Arena publish or rebalance, because a quote date is recorded only after a verified close is fetched. After deploying, run `pnpm smoke:prod -- --vercel` to verify core production routes. See [AGENTS.md](AGENTS.md) for release ownership and verification rules.

### Email configuration

Set a sending-scoped `RESEND_API_KEY` in GitHub Actions for nightly dispatch and in Vercel production for subscription confirmation. Both use `alerts@amberstocks.com` by default. To use a different verified Resend sender, set `ALERT_FROM_EMAIL` in GitHub Actions variables and Vercel production. The scheduled workflow reports missing mail configuration and unresolved digest deliveries as failures.

Run [Verify Filing Alert Email](https://github.com/Talyen/amber/actions/workflows/check-filing-alert-email.yml) on `main` to check that Resend accepts a message from the configured sender. The workflow uses Resend's test address and can run independently of SEC ingestion.

### Sunday Signal and distribution reporting

Sunday Signal is scheduled for Sundays at 16:23 UTC. Delayed runs can deliver until Monday at 16:00 UTC using Sunday’s issue date and 16:00 UTC signup cutoff. A manual run of the Sunday Signal workflow uses Resend’s synthetic test inbox. `pnpm send:digest --preview` renders the next issue as text with a configured database. The scheduled run freezes the issue and uses one delivery key per subscriber and issue. Reconcile delivery records and provider activity before retrying an unresolved send beyond the provider’s idempotency window.

Run `pnpm analytics:report 14` with a configured database to view aggregate chart copies and downloads, iframe copies, embed clicks, and Sunday Signal requests by route and referral group, followed by daily public REST API request and MCP tool call counts by operation, client family (from the User-Agent, which is not stored) and outcome, and daily new accounts, Sunday Signal requests and confirmations, and community Arena entries read from their existing tables. The report contains no visitor identifiers. Landing and page views have not been written to the database since December 7, 2026, so its page-view rows stop there. The root layout loads Vercel Web Analytics, which reports page views, routes and referrers in the Vercel dashboard without writing to Neon. Collection began on December 22, 2026.

Since December 28, 2026, MCP counts include only answered `tools/call` operations. Discovery, health checks, malformed requests and requests rejected before dispatch do not write to Postgres. One batch increments each tool and outcome by its actual call count.

### Public market data and Neon costs

Company details, comparisons, filings and insider signals share compressed Next.js data cache entries grouped by the first character of the symbol. A cache miss loads the group in one read transaction. Portfolio combinations reuse these entries. Daily refreshes invalidate quote data, targeted filing refreshes invalidate affected groups, and social images use a separate seven-day cache. Account and subscription writes still use Postgres directly.

For a free-tier safety margin, target less than 50 CU-hours and 3 GB of public transfer per month. Compare changes in Neon usage over a full week including weekday ingestion and Sunday Signal. Check the actual plan limits and database size before switching tiers. A spending notification alone does not stop billing.

## Documentation

| Document | Covers |
| --- | --- |
| [AGENTS.md](AGENTS.md) | How agents and maintainers check, commit, migrate and release |
| [Designing Amber](docs/DESIGN.md) | Interaction, layout and copy principles for every change to the UI, and how the featured figures are calculated |
| Valuation docs (see [Amber valuations](#amber-valuations)) | Method, coverage, publication, replay and research recovery |
| [MCP distribution](docs/MCP_DISTRIBUTION.md) | Registry listing, client setup and the MCP smoke test |
| [Post-launch plan](docs/POST_LAUNCH_PLAN.md) | Listing status, published stories and open growth work |
| [Launch drafts](docs/launch/) | Drafts behind published research stories |
| [Python client](clients/python/README.md) | Using and publishing the `amber-finance` client |

## License

Source-available for personal and educational use only. Commercial use, redistribution, or operating a competing hosted service is prohibited without written permission. See [LICENSE](./LICENSE).
