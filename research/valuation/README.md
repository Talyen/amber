# Prospective valuation capture (archived)

**Status:** Closed on December 22, 2026. All scheduled prospective research GitHub Actions workflows were retired so Amber can focus on site quality, coverage, and user growth. Production valuation refreshes continue in [`valuation-refresh.yml`](../../.github/workflows/valuation-refresh.yml).

For the five-year company valuation, start with the [research plan and results](../../docs/VALUATION_RESEARCH.md). The [recovery guide](../../docs/VALUATION_RESEARCH_RECOVERY.md) covers running the archived research from a private filesystem archive while Neon is unavailable.

## Rapid long-horizon development tests

Use a retained private replay to measure settings in one batch. The command reports sample sizes and timings and can run without Neon.

```sh
pnpm valuation:sweep --archive /path/to/frozen-replay.tar.gz --panel window-core --output sweep.json --benchmark
```

The sweep loads the 3-, 5-, and 7-year observations and prepares the incumbent, prior challenger, and legacy cash-yield forecasts once. It tests blends with a fixed 10% forecast and a range of calibration offsets. It records every score and checks stock rankings for the shortlist. The optional benchmark compares all four control scores with the existing full backtest. The legacy cash-yield control uses the incumbent's mature growth assumption. The matched sample comes from overlapping formations with observed returns. Use these results for exploration and freeze the shortlist before independent validation. One-year results have no weight in this sweep.

The [research workflow](../../.github/workflows/valuation-research.yml) archives product financials in the hour before the quarter's exchange close and again in the final 15 minutes. It uses the near-close capture when available, keeps the earlier capture as a fallback, and records the input observation time. Financials reflect filings ingested by that time. Routine EDGAR ingestion runs overnight, so filings published during the session can be absent. The workflow uses the first completed closing-price batch for each registered session. [Nightly ingestion](../../.github/workflows/ingest-filings.yml) can supply it. If ingestion is late or fails, a scheduled runner can collect the official-session daily close directly using the archived roster. The direct collection starts 15 minutes after the registered close and stops before the next regular session opens. It requires a positive-volume close for the exact date, corroborating symbol and exchange metadata, a usable prior share basis, and the existing 90% quote coverage floor. It stores the batch in the research archive without updating product prices. A separate receipt records execution at the next scheduled close. The first decision and entry dates are December 31, 2026 and January 4, 2027.

Manual dispatch defaults to a read-only readiness check of the registered calendar, executable engine references, and product and archive database access. The runner keeps captured inputs, forecasts and execution artifacts in its hash-checked database archive.

New product and expanded public decision archives freeze three-, five-, and seven-year fair-value estimates for large profitable operating companies. They retain the original DCF estimate and an alternative that applies its implied price growth to the formation close. The sample uses formation capitalization, positive reported operating and net income, and one share class per issuer. The three-year estimate rolls the base-case cash flows forward, the five-year estimate uses the native target, and the seven-year estimate extends mature growth. The forecast version is part of the frozen receipts. Earlier unversioned records replay in their original format. Price accuracy will be scored against comparable closing prices in formation share units as those cohorts mature.

The price score uses the decision anniversary and the original security's verified closing quote. It adjusts for reconciled splits, preserves missing outcomes in coverage, and withholds comparisons across exits and spinoffs. It reports errors for the DCF, market-anchored estimate, and flat-price control on matched names as a percentage of formation price, weighted by formation market capitalization. Quarterly reviews show equal-date results, disjoint-window sensitivity, and repeated issuers. The wealth and filing checkpoints continue to report their own measures.

Each price checkpoint also bounds the difference in error when a company has both forecasts but its terminal price is unresolved. A missing price can favor either forecast by at most the gap between the forecasts. The bound weights every such company by formation capitalization. Quarterly coverage reports retain these bounds with the share of capitalization carrying both forecasts.

Archived research quotes require a completed regular-session price bar with positive reported volume for the scheduled date. A zero-volume or missing-volume bar leaves the research price unresolved. Verified exchange evidence can still identify an unfilled order.

A filing dated on the formation day needs a matching accession in a public SEC Submissions catalog captured before the decision close. The SEC acceptance must be at or before the archived database observation time. The archive keeps the original catalog for review. An unverified filing leaves the affected forecast withheld.

```sh
pnpm valuation:prospective schedule 2026q4
pnpm valuation:prospective verify 2026q4
pnpm valuation:prospective restore 2026q4
```

For a late review of an archived entry, dispatch the workflow with the quarter and disable the readiness-only input. The [registration](prospective-registration.json) defines the execution policy, review deadlines and monitoring rules. The [calendar](prospective-calendar.json) covers exchange sessions through 2028 and needs the 2029 entry schedule before the 2028 year-end formation.

The scheduled SEC checkpoint collector saves the original issuer submissions, catalog shards, and Company Facts responses by content hash. It verifies that those responses reproduce the compacted files before scoring the first comparable filing. A fresh runner can recover the original responses with `restore`. Independently verified split and comparability support can be attached to a checkpoint revision through `actuals.supportingFiles`.

For each matured operating cash-flow checkpoint, the scorer decomposes signed error into revenue, net cash margin including financing effects, and diluted share count in formation units. It averages all six orders of substituting the realized inputs to allocate interactions. It also reports the error after replacing one forecast input at a time with the realized value. The two frozen engines use the same paired cash forecasts, with the decomposition count reported separately when comparable revenue or share information is missing. The quarterly review carries each formation's diagnostic once its checkpoint is measured. The decomposition uses hindsight and does not affect promotion decisions.

For a prospective wealth checkpoint, list the original market delivery, action and benchmark records, and applicable usage terms under `sources.wealth.supportingFiles`, with each file's name and SHA-256. Keep the files alongside the evidence manifest. The scorer verifies the digests and preserves the files in the private archive for replay and checkpoint revisions. Score wealth at the registered three-, five-, and seven-year clocks. Five years is the primary return horizon.

A fund's `benchmarkInputs` can span several dated files. Include each input and its original price and action files in `sources.wealth.supportingFiles`, using distinct filenames and listing a shared original file once. The windows must cover every registered trading session in the scoring period. Any overlap must agree on the nominal close and on cash distributions and splits. The scorer combines the verified observations before reconstructing the total-return track.

Quarterly monitoring checks overlapping and disjoint comparison windows. A fundamental forecast's window extends through the last original filing needed for the paired results.

Portfolio comparisons also report bounds on the difference in terminal net wealth. An unresolved security cancels to the extent the two portfolios own it at the same weight. The remaining weight difference carries any documented recovery bounds. A null endpoint denotes an unbounded side of the comparison. The annualized review still uses the registered complete-outcome rules.

Run `pnpm valuation:prospective reconcile-splits 2026q4 --evidence /path/to/verified-split-batch.json --archive` after the filing checkpoint.

Use `reconcile-splits` to add externally reviewed coverage in one revision. The batch manifest contains `schemaVersion: 1`, `quarter`, `horizon`, `observedAt`, `basedOnEvidenceSha256`, `source`, `supportingFiles` and `rows`. Keep the original source and review files alongside the batch and pin them by local filename and SHA-256. Each row supplies `securityId`, `issuerId`, the first original filing's `accession`, a coverage interval from the formation date through at least the acceptance date, and its `changes`. Each change has `date`, `newPerOld` and `source`. An empty change list represents verified coverage with no splits. A gap in coverage leaves the cash result withheld. The command preserves the original SEC attachments, holdings and other checkpoint evidence. The archive retains the batch and its source files and accepts a repeat of an applied batch as unchanged.

The quarterly review compares both frozen engines with the registered controls. Fundamental errors use persistence and normalized fundamentals on the same paired observations. Shareholder-return errors use the flat 10% and normalized cash-yield forecasts. After-cost ranking results use the measured normalized cash-yield and eligible equal-weight portfolios. Each comparison reports the equally weighted cohort average, the measured cohort count, and a disjoint-window sensitivity drawn from the cohorts with that control available. Negative differences indicate lower forecast error. Positive differences indicate higher portfolio returns. Incomplete wealth comparisons retain their documented terminal ranges.

The public quarterly review reports formation coverage before outcomes mature. It uses the financial receipt pinned by the frozen forecast to recover the screened security roster, identity and financial-input attrition, fund-sleeve counts, and the same-input shareholder-IRR and cash-yield ranking counts by market-cap group. It verifies each frozen ranking against its original forecast rows and identifies groups below the distinct-issuer floor. These counts describe the screened public-source research universe; they do not measure realized investment performance.

The weekday SEC Form 25 collector retains the original master index with the dated notice record. Hosted holding coverage looks back 90 calendar days before formation and matches those notices to frozen issuers and reports the affected intended portfolio weights as review leads. The index match uses the filer CIK, so an exchange-filed notice under a different CIK can be missed. An issuer-level notice does not establish which share class exited or its recovery. Older notice records without the original index stay labeled unverified until the exact source is retained; an absence of archived notices does not establish that no notice exists.

## Development studies

Each study keeps its frozen inputs, forecasts, outcomes and scores beside its write-up in this directory.

| Study | Write-up |
| --- | --- |
| Large profitable companies and sales efficiency, December 2026 cohorts | [Protocol](large-company-and-sales-efficiency-protocol.md), [results](december-cohort-results.md) |
| Loss-making companies over five years | [Protocol](loss-making-five-year-protocol.md) |
| Cloud companies across market cycles | [Protocol](cloud-cycle-protocol.md), [2017 continuation](cloud-continuation-study.md) |
| Semiconductor rebounds | [Protocol](semiconductor-rebound-protocol.md), [results](semiconductor-rebound-results.md) |
| Anthropic compute scenarios | [Valuation](anthropic-compute.md), [forecast checkpoint](anthropic-compute-checkpoint-2026-12-03.md) |
| Fair value sensitivity to operating assumptions | [Company comparison](company-comparison-2026-12-03.md) |
