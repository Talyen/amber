# Amber post-launch plan

Open distribution and growth work. Amber grows through organic search, AI search and agent integrations, without paid acquisition. Completed launch steps are in this file's Git history.

## Where Amber is listed

| Channel | Status |
| --- | --- |
| Google Search Console, Bing Webmaster Tools | Domain verified and `sitemap.xml` submitted |
| [Official MCP Registry](https://registry.modelcontextprotocol.io/?q=com.amberstocks%2Famber-finance), [Glama](https://glama.ai/mcp/connectors/com.amberstocks/amber-finance) | Listed with the production endpoint |
| [Amber Finance skill](../skills/amber-finance/SKILL.md) | Published in this repository |
| [`amber-finance` on PyPI](https://pypi.org/project/amber-finance/) | Published by [`publish-python-client.yml`](../.github/workflows/publish-python-client.yml) through Trusted Publishing |
| IndexNow | Pinged nightly by [`ingest-filings.yml`](../.github/workflows/ingest-filings.yml) |

See [MCP distribution](MCP_DISTRIBUTION.md) for the registry manifest and client setup.

## Published stories

| Story | Draft |
| --- | --- |
| [Free cash flow after stock comp at three software giants](https://amberstocks.com/research/hidden-dilution) | [hidden-dilution.md](launch/hidden-dilution.md) |
| [The buyback cannibals shrinking their share counts fastest](https://amberstocks.com/research/buyback-cannibals) | [buyback-cannibals.md](launch/buyback-cannibals.md) |
| [10-year revenue growth priced into Big Tech](https://amberstocks.com/research/big-tech-reverse-dcf) | [big-tech-reverse-dcf.md](launch/big-tech-reverse-dcf.md) |
| [Semiconductors: True FCF margin vs. priced-in growth](https://amberstocks.com/research/semiconductors-2x2) | [semiconductors-2x2.md](launch/semiconductors-2x2.md) |

## Open work

- [ ] **Show HN & directory submissions.** Ready-to-submit drafts live in [show-hn.md](launch/show-hn.md), [awesome-lists.md](launch/awesome-lists.md), and [google-sheets-template.md](launch/google-sheets-template.md).
- [ ] **Smithery listing.** Smithery retired its self-service publishing tools. A listing request went to Arcade developer support on November 27, 2026. [Smithery update](https://www.smithery.ai/future)
- [ ] **PulseMCP listing.** Submissions are paused. PulseMCP says it will pick up Official MCP Registry entries when ingestion resumes. [Submission status](https://www.pulsemcp.com/submit)
- [ ] **Search visibility.** Check how Amber's brand, docs and MCP server appear in search and AI answers. The agent-readiness audit (`npx is-agentic amberstocks.com`) scored 100/100 on November 27, 2026 (still cached at 100/100 on December 22, 2026; added Organization `PostalAddress` JSON-LD and linked the `amber-finance` Python client from `/developers`).
- [ ] **Page views.** Vercel Web Analytics has counted visits since December 22, 2026. Nothing counted them from December 7 until then, so conversion rates start on December 22.
- [ ] **Home page Sunday Signal sign-up.** From December 22, 2026 the home page carries the Sunday Signal form. Company pages (50%) and the home page (23%) took most recorded landings from November 27 to December 5, and the home page had no sign-up. Sign-ups were at zero on every page. Read `digest_request` for the `home` route in `pnpm analytics:report 30` around January 21, 2027. Remove the form if it has produced no requests.
- [ ] **Monetization checkpoint, only after organic pull is proven.** Keep core company pages, embeds and read-only agent APIs free. If revenue is wanted later, gate only power-user workflows such as unlimited real-time alerts, bulk exports, custom multi-portfolio tracking or higher-rate commercial API tiers.

## Known valuation coverage gaps

- `JPM` and `WFC` print other intangibles in their tangible common equity tables without tagging them. Reviewed balances live in [`verified-bank-intangibles.json`](../src/data/verified-bank-intangibles.json), keyed by filing. **Add an entry after each new 10-Q or 10-K.** Until then the bank is withheld. Its page also falls back from price to tangible book to price to book.
- `SYY` reorganized under holding-company CIK `0002134688`. `valuation-universe-public.py` now adopts the unique live SEC directory CIK automatically, and `ingest-edgar.ts` keeps the earlier history through `PREDECESSOR_CIK`, so `SYY` will qualify once `0002134688` files comparable periodic reports. **Add a `PREDECESSOR_CIK` entry when another company moves to a new CIK.** Without one its product page keeps the old CIK.

Run `pnpm valuation:coverage` for current counts and gaps.
