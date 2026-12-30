# Valuation research archive

**Status:** The scheduled prospective program closed on December 22, 2026 so Amber can focus on product, coverage, and user growth. Changes to a published rule are still registered and tested one at a time, and their studies are listed below. Production valuation refreshes continue in [`valuation-refresh.yml`](../../.github/workflows/valuation-refresh.yml).

- [Research decision, evidence, and limits](../../docs/VALUATION_RESEARCH.md)
- [Recover and replay the private research package](../../docs/VALUATION_RESEARCH_RECOVERY.md)

## Development studies

Each study stores its frozen inputs, forecasts, outcomes, and scores alongside its write-up in this directory.

| Study | Write-up |
| --- | --- |
| Large profitable companies and sales efficiency (Dec 2026 cohorts) | [Protocol](large-company-and-sales-efficiency-protocol.md), [results](december-cohort-results.md) |
| Loss-making companies over five years | [Protocol](loss-making-five-year-protocol.md) |
| Cloud companies across market cycles | [Protocol](cloud-cycle-protocol.md), [2017 continuation](cloud-continuation-study.md) |
| Semiconductor rebounds | [Protocol](semiconductor-rebound-protocol.md), [results](semiconductor-rebound-results.md) |
| Anthropic compute scenarios | [Valuation](anthropic-compute.md), [forecast checkpoint](anthropic-compute-checkpoint-2026-12-03.md) |
| Growth after a material acquisition | [Growth cap](acquired-growth-study.md), [pro forma growth](pro-forma-growth-study.md), [deals inside the prior period](acquisition-window-study.md) |
| Dividends inside the 10% return | [Study](dividend-return-study.md) |
| How fast bank returns fade | [Study](bank-return-persistence-study.md), [pooled rate](bank-return-persistence-pooled-study.md) |
| Profit that belongs to outside owners | [Study](noncontrolling-interest-study.md) |
| Fair value sensitivity to operating assumptions | [Company comparison](company-comparison-2026-12-03.md) |

## Replay and sweep commands

### Batch parameter sweep (no Neon required)

Measure 3-, 5-, and 7-year settings against a retained private replay in one pass:

```sh
pnpm valuation:sweep --archive /path/to/frozen-replay.tar.gz --panel window-core --output sweep.json --benchmark
```

This prepares the incumbent, prior challenger, and legacy cash-yield forecasts once, tests blends with a fixed 10% path across calibration offsets, and records shortlist rankings. `--benchmark` compares all four control scores against the full backtest. Results come from overlapping formations and are for exploration only; one-year results carry zero weight.

### Prospective cohort tooling (archived)

```sh
pnpm valuation:prospective schedule 2026q4
pnpm valuation:prospective verify 2026q4
pnpm valuation:prospective restore 2026q4
pnpm valuation:prospective reconcile-splits 2026q4 --evidence /path/to/verified-split-batch.json --archive
```

The [registration](prospective-registration.json) defines execution policy, review deadlines, and monitoring rules. The [calendar](prospective-calendar.json) lists exchange sessions through 2028 (starting with decision date December 31, 2026 and entry date January 4, 2027).

## How the archived prospective protocol worked

This summarizes the frozen design for interpreting archived cohorts and receipts.

- **Capture and cutoffs:** The retired `valuation-research.yml` workflow captured product financials in the final hour before a quarter's close (retaining the near-close capture with an earlier fallback), using the first completed closing-price batch from [nightly ingestion](../../.github/workflows/ingest-filings.yml) or a direct post-close fallback (requiring positive volume, matching exchange metadata, usable share basis, and a 90% quote coverage floor). Formation-day filings required a matching SEC Submissions accession accepted at or before the archived observation time; unverified filings withheld the forecast.
- **Frozen forecasts:** Archives froze 3-, 5-, and 7-year estimates (both original DCF and market-anchored variants) for large profitable operating companies with one share class per issuer, recording forecast versions in hash-checked receipts.
- **Price scoring and error bounds:** Outcomes score on the decision anniversary in formation share units (adjusting for reconciled splits and withholding exits/spinoffs), reporting cap-weighted error as a percentage of formation price alongside equal-date, disjoint-window, and repeated-issuer views. Unresolved terminal prices carry explicit capitalization-weighted error bounds equal to the gap between paired forecasts.
- **Cash-flow decomposition:** Matured cash-flow checkpoints decompose signed error into revenue, net cash margin (including financing effects), and diluted shares by averaging all six substitution orders alongside one-at-a-time substitutions. Decomposition uses hindsight and does not affect promotion decisions.
- **Wealth checkpoints and split reconciliation:** Wealth scoring (primary horizon: 5 years) pins all market, action, and benchmark source files by filename and SHA-256 under `sources.wealth.supportingFiles`, requiring contiguous session coverage and agreement on any overlapping dates. `reconcile-splits` applies externally reviewed split batches (`schemaVersion: 1`, pinned source files, and explicit coverage intervals per security) without overwriting original SEC attachments; gaps in coverage leave the cash result withheld. Unresolved holdings carry explicit terminal wealth bounds (`null` marks an unbounded side).
- **Quarterly reviews and delisting notices:** Reviews compare frozen engines against persistence, normalized fundamentals, flat 10%, and cash-yield controls (negative differences = lower error; positive = higher return), plus pre-outcome formation coverage counts by market-cap group. Weekday Form 25 collection retains original SEC master indexes and flags 90-day pre-formation issuer matches as review leads (filer-CIK matching can miss exchange-filed notices, and an issuer notice does not identify share-class recovery).
