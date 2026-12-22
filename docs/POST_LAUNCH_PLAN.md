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

- [ ] **Smithery listing.** Smithery retired its self-service publishing tools. A listing request went to Arcade developer support on November 27, 2026. [Smithery update](https://www.smithery.ai/future)
- [ ] **PulseMCP listing.** Submissions are paused. PulseMCP says it will pick up Official MCP Registry entries when ingestion resumes. [Submission status](https://www.pulsemcp.com/submit)
- [ ] **Search visibility.** Check how Amber's brand, docs and MCP server appear in search and AI answers. The November 27, 2026 agent-readiness audit scored 100/100. Rerun it with `npx is-agentic amberstocks.com`.
- [ ] **Which loops drive repeat visits.** Compare chart copy, download and embed click counts from `pnpm analytics:report 14` with page views in the Vercel Web Analytics dashboard. On December 19, 2026 MCP and REST usage was active while sign-ups were at zero.
- [ ] **Monetization checkpoint, only after organic pull is proven.** Keep core company pages, embeds and read-only agent APIs free. If revenue is wanted later, gate only power-user workflows such as unlimited real-time alerts, bulk exports, custom multi-portfolio tracking or higher-rate commercial API tiers.

## Known valuation coverage gaps

On December 19, 2026 the largest withheld companies were held back by deliberate filing safeguards:

- `JPM` and `WFC` omit `us-gaap` other intangibles.
- `IBM` omits `OperatingIncomeLoss`.
- `V` has multiple share classes.
- `SYY` reorganized under holding-company CIK `0002134688`.

Run `pnpm valuation:coverage` for current counts and gaps.
