# Prospective valuation capture

The [research workflow](../../.github/workflows/valuation-research.yml) archives product financials in the hour before the quarter's exchange close and again in the final 15 minutes. It uses the near-close capture when available, keeps the earlier capture as a fallback, and records the input observation time. Financials reflect filings ingested by that time. Routine EDGAR ingestion runs overnight, so filings published during the session can be absent. The workflow waits for [nightly ingestion](../../.github/workflows/ingest-filings.yml) to publish the completed closing-price batch before freezing forecasts and intended portfolio weights. A separate receipt records execution at the next scheduled close. The first decision and entry dates are December 31, 2026 and January 4, 2027.

Manual dispatch defaults to a read-only readiness check of the registered calendar, executable engine references, and product and archive database access. The runner keeps captured inputs, forecasts and execution artifacts in its hash-checked database archive.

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
