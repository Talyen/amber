# Amber post-launch plan

Amber grows through organic search, AI search, and agent integrations, with no paid acquisition. Completed launch steps live in Git history.

## Active channels

| Channel | Status |
| --- | --- |
| Google Search Console, Bing Webmaster Tools | Domain verified and `sitemap.xml` submitted |
| [Official MCP Registry](https://registry.modelcontextprotocol.io/?q=com.amberstocks%2Famber-finance), [Glama](https://glama.ai/mcp/connectors/com.amberstocks/amber-finance) | Listed with the production endpoint ([setup & manifest](MCP_DISTRIBUTION.md)) |
| [Amber Finance skill](../skills/amber-finance/SKILL.md) | Published in this repository |
| [`amber-finance` on PyPI](https://pypi.org/project/amber-finance/) | Published via Trusted Publishing ([`publish-python-client.yml`](../.github/workflows/publish-python-client.yml)) |
| IndexNow | Pinged nightly by [`ingest-filings.yml`](../.github/workflows/ingest-filings.yml) |

## Published stories

| Story | Draft |
| --- | --- |
| [Free cash flow after stock comp at three software giants](https://amberstocks.com/research/hidden-dilution) | [hidden-dilution.md](launch/hidden-dilution.md) |
| [The buyback cannibals shrinking their share counts fastest](https://amberstocks.com/research/buyback-cannibals) | [buyback-cannibals.md](launch/buyback-cannibals.md) |
| [10-year revenue growth priced into Big Tech](https://amberstocks.com/research/big-tech-reverse-dcf) | [big-tech-reverse-dcf.md](launch/big-tech-reverse-dcf.md) |
| [Semiconductors: True FCF margin vs. priced-in growth](https://amberstocks.com/research/semiconductors-2x2) | [semiconductors-2x2.md](launch/semiconductors-2x2.md) |

## Organic search baseline (Dec 2026)

Our first acquisition test targets users searching for a stock or comparing two companies on existing overview and comparison URLs (keeping sitemap, refresh cadence, and data reads unchanged). Count website visits separately from API calls, crawlers, and impressions.

Google Search Console (Nov 26 to Dec 26, 2026) showed 3 web clicks, 5.12K impressions, 1.37K indexed pages, and 871 discovered-not-indexed pages:

| Landing page | URLs with impressions | Impressions | Clicks |
| --- | ---: | ---: | ---: |
| Company overview | 349 | 4,295 | 0 |
| Stock comparison | 69 | 170 | 2 |
| Home | 1 | 54 | 1 |

Vercel Web Analytics (collection started Dec 22, 2026) showed 1 Google-referred non-bot page view (a VMC 8-K page) in its first 7 days. Re-check referrals without new instrumentation:

```sh
vercel metrics vercel.analytics.page_view.count --project amber --scope talyen-s-projects --since 7d --group-by referrerHostname --group-by route --group-by isBot --limit 100
```

**Next experiment:** Test plain-language stock analysis and comparison titles/descriptions on existing pages (mentioning fair value only when published). Compare equal 31-day GSC windows alongside Vercel Analytics referrals before expanding the crawl footprint.

## Open growth work

- [ ] **Show HN & directory submissions:** Ready-to-submit drafts live in [show-hn.md](launch/show-hn.md), [awesome-lists.md](launch/awesome-lists.md), and [google-sheets-template.md](launch/google-sheets-template.md).
- [ ] **Smithery listing:** Self-service publishing is retired ([Smithery update](https://www.smithery.ai/future)); listing request sent to Arcade developer support on Nov 27, 2026.
- [ ] **PulseMCP listing:** Submissions are paused ([status](https://www.pulsemcp.com/submit)); expected to auto-import from the Official MCP Registry when ingestion resumes.
- [ ] **Search & AI visibility:** Track how Amber's brand, docs, and MCP server appear in search and AI answers (`npx is-agentic amberstocks.com` scored 100/100 on Nov 27 and Dec 22, 2026).
- [ ] **Home-page Sunday Signal review (around Jan 21, 2027):** Check `digest_request` for the `home` route via `pnpm analytics:report 30` (form added Dec 22, 2026) and remove it if it produces no sign-ups.
- [ ] **Monetization guardrail (only after organic pull is proven):** Keep core company pages, embeds, and read-only agent APIs free. Gate only power-user workflows (unlimited real-time alerts, bulk exports, multi-portfolio tracking, or commercial API tiers).

## Recurring coverage maintenance

Run `pnpm valuation:coverage` to list valuation counts and gaps. It reads the latest published snapshot and the company list bundled in the checkout, so market caps can be older than the valuations. Two manual upkeep items remain:

- **Untagged bank intangibles (`JPM`, `WFC`):** Add reviewed balances to [`verified-bank-intangibles.json`](../src/data/verified-bank-intangibles.json) after each new 10-Q or 10-K. Until updated, the bank's valuation is withheld and its page falls back from P/TBV to P/B.
- **Holding-company CIK moves (e.g. `SYY` -> `0002134688`):** Add a `PREDECESSOR_CIK` entry in `ingest-edgar.ts` whenever an issuer reorganizes under a new CIK so its product page keeps historical filings and adopts the new CIK cleanly.
