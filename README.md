# Amber

Free SEC EDGAR stock screener, stock-based compensation (SBC) analyzer, Reverse DCF calculator, keyless fundamental REST API, and finance MCP server for long-term investors. Live at [amberstocks.com](https://amberstocks.com).

See [Designing Amber](docs/DESIGN.md) for product and chart principles, and [Weekly SEC Fundamental Snapshot](docs/WEEKLY_SNAPSHOT.md) for the auto-updated weekly rankings table.

## Features

| Surface | What it does |
| --- | --- |
| **Explore (`/`)** | Screens 700+ Nasdaq and NYSE companies by True FCF margin, SBC burden, 4-year net dilution, implied 10-year revenue growth, and curated lenses (Cash Machines, Buybacks, Underpriced, Rule of 40, High SBC, Insider Buys, Material Events) with a composable screener drawer that also filters by sector and by US or global listing. |
| **Company Workspace (`/t/[ticker]`)** | True FCF (FCF minus SBC), diluted share history, revenue Sankeys, True FCF waterfalls, Price vs. Fundamentals charts, sector-native metrics (Bank/Insurer P/TBV and ROTCE/ROE; REIT P/FFO), client-side Reverse DCF and 5-year Scenario Builder with account-synced Saved Theses, plus 10-K/10-Q prose diffs, 8-K events, and Form 4 insider buys with email alerts. |
| **Signal Feed (`/feed`)** | Prioritized stream of 10-K/10-Q diffs, 8-K events, Form 4 insider trades, and market news, filterable by ticker or watchlist. |
| **Compare & Portfolio (`/compare`, `/portfolio`)** | Side-by-side multi-company comparisons with indexed 5-year charts and shareable URLs, plus weight- or dollar-based portfolio analysis showing aggregate priced-in growth, True FCF quality, SBC drag, sector concentration, and weighted thesis returns. |
| **Lenses, Sectors, Rankings & Research** | Curated lens reports (`/lenses/[slug]`), sector benchmarks (`/sectors`), nightly rankings (`/rankings`), weekly recaps (`/research/weekly`), and data-backed stories (`/research`). |
| **Calculators & Widgets** | Standalone calculators (`/reverse-dcf-calculator`, `/sbc-dilution-calculator`, `/fcf-yield-calculator`, `/rule-of-40-calculator`) pre-loaded with live EDGAR data (`?ticker=NVDA`), an iframe widget builder (`/widgets`), and dynamic SVG badges (`/api/badge/[ticker]`). |
| **Public API & MCP (`/docs`, `/developers`, `/mcp`)** | Read-only JSON, Markdown, and CSV endpoints (`/api/v1/*`, `/api/public/*`, including `?format=csv` for Google Sheets `=IMPORTDATA(...)`), OpenAPI spec, `/llms.txt`, `/llms-full.txt`, no-sign-in MCP server at `/api/mcp`, [API examples](examples/README.md), and a [Python client](clients/python/README.md). |
| **Arena & Profiles (`/arena`, `/u/[handle]`)** | Time-weighted monthly and yearly paper-portfolio leaderboards with server-locked entry prices restated for later stock splits, rebalance history, benchmark bots, and public investor profiles. |

## Stack

- **App & Hosting:** Next.js 16 (App Router, TypeScript 7) on Vercel
- **Database & Auth:** Neon Postgres (Drizzle ORM) + Better Auth
- **Styling & Visuals:** Tailwind CSS v4, custom precision SVG charts, `Inter` + `JetBrains Mono` (`tabular-nums`), light/dark tokens, 2x PNG card exports
- **Batch Pipeline:** Nightly GitHub Actions ingestion of SEC EDGAR XBRL, Form 4, Form 8-K, DEF 14A proxies, and 10-K/10-Q prose diffs ([`.github/workflows/ingest-filings.yml`](.github/workflows/ingest-filings.yml)), with zero live LLM calls on user page loads

## Local development

Use Node.js 24 and pnpm 11, matching CI. `package.json` pins both, and Vercel follows its Node.js version. Amber runs locally with bundled company data; add variables from [`.env.example`](.env.example) to `.env.local` for database-backed features like sign-in.

```bash
pnpm install
pnpm dev
```

Open [http://localhost:3000](http://localhost:3000).

Run the full CI verification suite locally:

```bash
pnpm exec playwright install chromium
pnpm lint && pnpm typecheck && pnpm test && pnpm test:python && pnpm build:fixture && pnpm test:browser
```

- `pnpm test:python` runs filing-parser/valuation tests (requiring Python 3.11 with the `lxml`, `numpy`, `openpyxl` and `xlrd` versions pinned in [`checks.yml`](.github/workflows/checks.yml)) and the Python client tests in `clients/python/tests`.
- `pnpm build:fixture` builds without `.env.local` database credentials, matching CI so prerendered pages align with the bundled test data.
- Set `AMBER_TEST_POSTGRES_URL` to a disposable local Postgres instance to enable concurrency, share repair, seeder replay, authenticated API, and simulated Resend Sunday Signal tests via `pnpm test:postgres` and `pnpm test:browser` (`AMBER_TEST_DIGEST_RESEND` defaults to `1` when set; pass `0` to test the unconfigured-sender path).

## Data coverage and valuations

The nightly job screens up to 1,000 Nasdaq and NYSE issuers from the SEC ticker directory (one listing per issuer, prioritizing tracked and top-500 mega-cap companies) via `pnpm ingest:edgar`, and merges non-SEC global top-500 companies listed in [`src/data/global-companies.json`](src/data/global-companies.json) via `pnpm ingest:global` (normalized to USD via [`src/lib/fx-rates.ts`](src/lib/fx-rates.ts)):

- **Operating companies:** Requires recent USD financials, identifiable cash CapEx (including E&P spending), shares outstanding, and a valid close.
- **Financials, Insurers & REITs (`SIC 6000-6799`):** Extracts preferred stock and goodwill/intangibles for Bank P/TBV and ROTCE on common equity (withholding P/TBV when preferred dividends lack a usable balance) and D&A for REIT FFO.
- **Share counts:** Company Facts omits counts filed by share class, so those come from the filing itself. Splits are read from restated comparatives. A year without a reported count is unavailable, never copied from another year. The 4-year share trend needs two counts exactly four fiscal years apart, and is withheld when the latest count differs from the last fiscal year by more than 25%, or when any year falls by more than 25% or grows by more than 75%.
- **Sectors:** Follow the SEC industry code ([`sector-classification.ts`](src/lib/sector-classification.ts)). Codes that mix unrelated businesses, such as 7389, can take a reviewed sector from [`reviewed-sectors.json`](src/data/reviewed-sectors.json).
- **Manual supplements:** Filing values missing from SEC Company Facts live in [`src/data/filing-supplements.ts`](src/data/filing-supplements.ts) with source links and reporting periods.

Company pages, the Underpriced screener, Compare, Portfolio Analyzer, and public APIs all read one official published five-year valuation per security. User scenarios and reverse DCF are labeled separately. See [Amber's standard valuation](docs/OPERATING_VALUATION.md) for the methods and rules.

## Production operations

- **Releases:** Git pushes do not auto-deploy. Run `pnpm release` to apply and verify SQL migrations in `drizzle/` against production and deploy to Vercel, then run `pnpm smoke:prod -- --vercel`. On a fresh database, run a successful quote sync after `0012_company_quote_date.sql` before using Arena publish or rebalance. See [AGENTS.md](AGENTS.md) for release rules.
- **Filing alerts & email:** Set a sending-scoped `RESEND_API_KEY` in GitHub Actions (nightly dispatch) and Vercel production (confirmations). Default sender is `alerts@amberstocks.com`; override with `ALERT_FROM_EMAIL` in both places. Test delivery anytime with [Verify Filing Alert Email](https://github.com/Talyen/amber/actions/workflows/check-filing-alert-email.yml).
- **Sunday Signal:** Runs Sundays at 16:23 UTC (delayed runs can send through Monday 16:00 UTC using Sunday's issue date and 16:00 UTC cutoff). Preview the next issue locally with `pnpm send:digest --preview`. Manual workflow runs target Resend's synthetic test inbox. The same workflow rebuilds the [weekly snapshot](docs/WEEKLY_SNAPSHOT.md) from the live site (`pnpm snapshot:weekly`) and leaves the previous one in place if the site returns an error. Reconcile delivery records before retrying unresolved sends past the provider's idempotency window.
- **Analytics:** Run `pnpm analytics:report 14` (with DB configured) for privacy-safe aggregate counts of exports, embeds, Sunday Signal sign-ups, new accounts, Arena entries, REST API calls, and answered MCP `tools/call` operations. Exports, embeds, sign-up requests, API calls and MCP calls are Vercel custom metrics (`distribution.events` and `api.requests`, kept for 90 days), so they never wake Neon; the report needs a signed-in Vercel CLI to read them and adds the earlier counts stored in Postgres. Page views and referrers are tracked in Vercel Web Analytics.
- **Caching & Neon budget:** Public company, comparison, filing, and insider reads share compressed Next.js data cache entries grouped by the ticker's first character, invalidated by daily quote and targeted filing refreshes (social images use a 7-day cache; filing permalinks read the same disclosure entries as company pages). After the nightly purge, `POST /api/revalidate` with `{"scope":"warm"}` reloads those groups and the weekly recaps in one pass, so visitors do not wake Neon one group at a time. Cache entries survive releases, so bump the version in a cache key when its stored shape changes. Target under 50 CU-hours and 3 GB public transfer per month for free-tier headroom, evaluated over a full week including weekday ingestion and Sunday Signal.

## Documentation

| Document | Covers |
| --- | --- |
| [AGENTS.md](AGENTS.md) | Checking, committing, migrating, and releasing Amber |
| [Designing Amber](docs/DESIGN.md) | UI, chart, and copy principles, plus featured metric definitions |
| [Standard valuation](docs/OPERATING_VALUATION.md) | Valuation models, filing rules, refresh, rollback, and replay |
| [Valuation research](docs/VALUATION_RESEARCH.md) | Research decision, evidence, and limitations |
| [Research recovery](docs/VALUATION_RESEARCH_RECOVERY.md) | Restoring and replaying the frozen research package |
| [Research archive](research/valuation/README.md) | Study index and archived prospective protocol |
| [Weekly snapshot](docs/WEEKLY_SNAPSHOT.md) | Generated rankings table, rebuilt every Sunday |
| [MCP distribution](docs/MCP_DISTRIBUTION.md) | Registry manifest, client setup, and MCP smoke test |
| [Amber Finance skill](skills/amber-finance/SKILL.md) | Agent skill instructions for Amber MCP and API |
| [Post-launch plan](docs/POST_LAUNCH_PLAN.md) | Distribution channels, organic baseline, and open growth work |
| [Launch drafts](docs/launch/) | Drafts behind published research stories |
| [Python client](clients/python/README.md) | Using and publishing `amber-finance` |

## License

Source-available for personal and educational use only. Commercial use, redistribution, or operating a competing hosted service is prohibited without written permission. See [LICENSE](./LICENSE).
