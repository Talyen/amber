# Amber's standard valuation

Amber publishes one official result per issuer and listed share class. The result gives a five-year expected share price, fair value per share on the valuation date, and the highest entry price that would provide a 20% discount. All amounts are USD per share. If Amber cannot verify an estimate, the result gives the reason.

## How the estimate works

| Business | Calculation | What to check |
| --- | --- | --- |
| Profitable operating company | Start from the share price and a 10% annual reference path. Adjust the forecast using the company's revenue growth, margin change, price relative to operating earnings and share dilution compared with peers. Combine it with a growth-at-a-reasonable-price estimate when the inputs support it. The growth estimate can move the operating forecast by up to 40% of the starting share price. Discount the five-year target at 10% annually. | Check the valuation date, filing, method, and provisional status. A company outside the original healthy, growing research group can have an estimate with weaker supporting evidence. |
| Deposit-taking bank with verified inputs | Start with tangible common equity per share. Project earnings from normalized returns on tangible equity. Estimate the dividend payout from three fiscal years of cash dividends paid to common shareholders divided by those years’ combined common earnings. Use 45% when the filings lack a complete, economically valid ratio. Retain capital for growth before paying dividends. Discount the five-year terminal price and the intervening distributions separately and add them. Optional model parameters also support partial franchise ROTCE persistence, through-the-cycle credit provision adjustments, and buyback accretion or dilution relative to tangible book value. | Preferred equity, goodwill and other intangible assets must be accounted for (preferred equity may be reconciled from total stockholders' equity minus unambiguous common equity components when corroborated by preferred stock disclosures, and goodwill plus finite-lived intangibles are accepted when indefinite-lived intangibles are absent). Missing inputs can prevent a valuation even for a large bank. |
| Other or incomplete | Give the reason, including missing comparable filings, uncertain share basis, or unsupported business economics. A previous verified operating estimate may still be available on its original date. Dedicated challenger engines for REITs (`reit-ffo-v1`), insurers (`insurer-roe-v1`), unprofitable high-growth issuers (`growth-bridge-v1`), and nuanced operating companies (`operating-nuanced-v2`, using EV/EBIT, sector-shrunk peer medians, multi-year margin normalization, cash conversion, dividend present value, and a fundamental anchor) are available for out-of-sample cohort testing before any default cutover. | The company can still have financial statements, price data, sector multiples, and user scenarios. |

The company page rationale displays both the **implied five-year IRR** at the comparison close (including projected distributions for banks) and a **fundamental range** derived from non-price operating sensitivity shocks alongside discount-rate sensitivity.

A share with $100 of estimated fair value has an $80 entry ceiling. At $80 the discount is 20% and the upside to fair value is 25%. The company page and the Underpriced screener identify the comparison close. The screener applies additional size, growth and eligibility filters. Its list can be much smaller than the number of valued companies.

Company pages, comparisons, Portfolio Analyzer, exports, embeds, the public API and MCP use the same published record. For programmatic use read `officialValuation.status`, then its value, date and method or its reason. `operatingValuation` and the deprecated `operatingValuationShadow` are compatibility fields for operating-company details. Amber's API policy requires at least 90 days' notice for an announced retirement. User-edited assumptions, saved theses, alerts against those theses, and reverse DCF each answer a separate question. Resetting the official scenario restores the dated estimate.

## How a filing qualifies

Amber requires a dated filing, comparable financial periods, a verified listed share class and a matching market close.

- **Operating income.** If the standard subtotal is missing, Amber follows the calculation referenced or embedded in the filing. It reconciles pretax income, identified nonoperating items and their component amounts to the original consolidated statement for both periods, allowing for the issuer’s rounding. For newly discovered calculations it verifies the consolidated revenue line used for growth and margins. A mixed expense that cannot be separated can keep a company unvalued.
- **Revenue and margins.** When a US GAAP periodic filing gives competing revenue amounts for either comparable period, Amber follows the primary income statement’s calculation to identify the revenue line used in operating income. It verifies that line in both periods before measuring sales growth and operating margin. An unresolved conflict withholds the new estimate.
- **Common stock.** The filing cover can distinguish a direct common listing from notes or a separately listed preferred security. For a single listed preferred series, Amber requires a filed preferred claim no larger than 5% of common market cap. This is a coverage safeguard. Ambiguous instruments, unverified preferred claims and unresolved common classes still require separate evidence. Both periods’ earnings and diluted EPS must corroborate a unit correction. A split after period end also needs matching exchange price history.
- **Foreign statements.** Amber reads timely 20-F, 40-F and interim 6-K filings. It can join earnings and per-share tables in consolidated quarterly statements, matching their dates, currencies, units and diluted EPS. It verifies the listed receipt ratio against the filing and converts both periods using the same dated USD exchange rate. If the index mixes an ADR price with ordinary shares, a separate dated filing must reconcile issued shares, treasury shares and voting rights. A fair value can qualify while balance-sheet health or shortlist eligibility remains unverified.

Amber calculates headline market cap by multiplying the listed price by outstanding shares expressed in that security’s units. Filing history and per-share forecasts use the applicable period’s diluted shares in the same units. The share registry records each corrected issuer, receipt ratio, outstanding-share measurement date, publication date and filing links. GSK, Haleon, JD.com, KE Holdings, Li Auto, Tenaris and TIM Brasil needed receipt conversions. Embraer’s November 16 ADS split changed each receipt from four ordinary shares to one. Rio Tinto’s group cap includes its two economically equivalent listed classes. Sandisk’s annual, trailing and quarterly denominators reflect its eight-for-one split when paired with a post-split quote. [Listed-share evidence](../src/data/verified-listed-shares.json), [Split evidence](../src/data/verified-share-splits.json)

### TSMC and Anthropic coverage

TSMC trades in New York as TSM. The 20-F cover footnote identifies the depositary listing, and the filing specifies five common shares per ADS. The quarterly forecast uses the consolidated TWD income statement and the diluted EPS note for the same quarter and prior-year quarter. The company ledger uses the 2025 annual filing’s NT$31.37 per USD translation for its three comparative years. Trailing amounts combine annual and nine-month figures in TWD before translation at the December 1 FX rate. [Annual filing](https://www.sec.gov/Archives/edgar/data/1046179/000162828026025362/tsm-20251231.htm), [Quarterly filing](https://www.sec.gov/Archives/edgar/data/1046179/000104617926000801/a2026q3consolidatedreport-.htm)

Anthropic trades on Nasdaq as ANT. Its November prospectus supplies three fiscal years and the nine-month comparison through September. The ledger uses the historical balance sheet and weighted-average shares. The initial market cap uses the post-offering Class A and Class N economic shares, including the exercised overallotment. It excludes the wholly owned subsidiary’s Class N shares and the two shares without economic rights. The prospectus supplies financial history while the operating model awaits an eligible periodic filing. [Final prospectus, capitalization and financial statements](https://www.sec.gov/Archives/edgar/data/2130357/000162828026074944/anthropicpbc-424b4.htm), [Closing announcement](https://www.anthropic.com/news/ipo-close)

## What the historical tests support

On 80 matched large-company observations across eight overlapping dates, the operating candidate's average absolute five-year price error was $64.58 per $100 of starting price, versus $78.92 for fixed 8% annual growth and $73.50 for 10%. The five-largest-company subset also favored the model. The separate test of individual stock picks was mixed. The expanded set of peers and companies has less historical evidence than the original group. [Operating research decision and evidence](VALUATION_RESEARCH.md)

The bank replay uses the latest quarterly balance sheet available on each June formation date, as the published model does. Both versions use identical filings, prices and capital assumptions. Across 18 of 56 candidate observations (three banks, seven overlapping June dates from 2015 through 2021), using filed payouts reduced mean absolute five-year share-price error from $34.01 to $29.56 per $100 of starting price. Each date receives equal weight, and each bank within a date receives equal weight. Only two banks supplied enough dividend history to change a forecast. [Bank development results](../research/valuation/bank-largecap-development-receipt.json)

A second check started with all 122 common equity holdings in the regional-bank ETF KRE’s March 2020 filing and excluded previously tested issuers. Eleven banks supported a June 2020 forecast. Ten had a June 2025 closing price independently confirmed against the fund’s reported position in the same share class. The filed payout changed six forecasts. Five moved closer to the realized price and one moved farther away. Mean absolute error fell from $71.05 to $63.43 per $100 of starting price. The fixed payout underestimated all ten terminal prices. The revised model underestimated eight. The small samples, incomplete filing coverage and single regional-bank formation date limit generalization. Both tests measure share prices and exclude dividends from the realized outcome. [Regional-bank inputs and exclusions](../research/valuation/bank-regional-development-panel.json), [Scored results](../research/valuation/bank-regional-development-receipt.json)

To reproduce either set of scores, pass its development panel and an output path to `node --experimental-strip-types scripts/valuation-bank-benchmark.ts`. The receipts include both payout assumptions’ five-year targets for every matched observation.

## Rules for changing the method

Keep one official answer per security. The calculation, the rule that selects a method by business type, and the reader that serves the published result stay in distinct roles: a page reads the result, and a refresh invokes the engine.

- **Five-year target** means the expected price of one share at the end of year five. Track dividends separately when scoring total shareholder returns. Express both the forecast and observed price on a verified comparable share basis.
- **Fair value** is the model's estimate at the valuation date. For the released operating method, preserve the calculation that discounts the five-year target at the stated hurdle rate. Where a method explicitly values interim distributions, reconcile their present value and the terminal value. Document how much comes from each.
- **Price comparison** uses one shared calculation. Discount is `1 − price / fair value`. Upside is `fair value / price − 1`. A $100 fair value gives an $80 entry ceiling at a 20% margin of safety and 25% upside at that price. Retain the original close and its date. A later quote can produce a dated comparison after identity and split checks. If comparability is uncertain, show the last verified comparison with its date.
- **A new method** needs a distinct economic reason, obtainable inputs and a historical comparison. Document its selection rule before observing outcomes. Use the coverage report (`pnpm valuation:coverage`) to choose which gap to close next.
- **Historical tests** use point-in-time filings and the share class available on each forecast date. Compare matched five-year price errors against the fixed 8% and 10% paths, report the largest issuers separately, evaluate the 20% discount calls separately, and report missing outcomes, delistings, mergers and repeated issuers.
- **Refreshes** publish a whole version atomically and reproduce the same output from the same inputs. A failed refresh leaves the last verified snapshot in place with its original date.

## Publication and recovery

The [hosted valuation refresh](../.github/workflows/valuation-refresh.yml) captures the listed Amber universe, SEC filing data and exchange closes. It calculates and validates the operating and bank records before publishing a combined snapshot to the `valuation-data` branch. The application reads this snapshot with caching. The application release also bundles verified data for recovery. The refresh compares every official result in the live search index with the publication. If a provider omits a closing observation on a repeat run, Amber can recover a previously verified close only for that same session, filing and security after checking the current listing and split history. Valuation publication and lookup can run without Neon. Product pages can consult the database separately for company fundamentals and user accounts.

The data branch keeps `latest.json` and the prior publication in `previous.json`. To roll back, use a clean checkout of that branch, verify the date and contents of the desired snapshot, restore the verified version as `latest.json`, and commit and push normally. Refresh the same product caches used by the scheduled job and verify the public company and screener endpoints against the restored file. The application release commit and the data publication commit identify different changes.

For the original registered research cohorts, follow the [private evidence recovery instructions](VALUATION_RESEARCH_RECOVERY.md). Their frozen forecasts and model definitions support historical review.

### Replay a publication

From a clean application checkout at the generating revision, use Node 24, Git and an empty output directory. Fetch the data branch and set `DATA_REV` to the data commit being checked. The workflow run identifies the corresponding application revision. The two compressed files contain the normalized public inputs used by the calculators.

```sh
git fetch origin valuation-data
: "${DATA_REV:?Choose the data publication commit}"
out=$(mktemp -d)
git show "$DATA_REV:operating-inputs.json.gz" > "$out/operating-inputs.json.gz"
git show "$DATA_REV:bank-inputs.json.gz" > "$out/bank-inputs.json.gz"
node --experimental-strip-types scripts/valuation-universe-price.ts "$out/operating-inputs.json.gz" --output "$out/operating.json"
node --experimental-strip-types scripts/valuation-bank-publish.ts "$out/bank-inputs.json.gz" "$out/bank.json"
node --experimental-strip-types scripts/valuation-publish-snapshot.ts "$out/operating.json" "$out/bank.json" "$out/replay.json"
git show "$DATA_REV:latest.json" > "$out/expected.json"
node --experimental-strip-types scripts/valuation-verify-replay.ts "$out/expected.json" "$out/replay.json"
```

The replay comparison checks every field and number sign, with absolute and relative numerical tolerances of 1e-12 for differences in floating-point calculations across platforms. Byte comparison is also useful when replaying on the original runner. During a rollback, restore both compressed inputs from the same known-good commit as the snapshot. This preserves replay for the restored publication.
