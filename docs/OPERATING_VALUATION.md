# Amber's standard valuation

Amber publishes one official result per issuer and listed share class. The result gives a five-year expected share price, fair value per share on the valuation date, and the highest entry price that would provide a 20% discount. All amounts are USD per share. If Amber cannot verify an estimate, the result gives the reason.

## How the estimate works

| Business | Calculation | What to check |
| --- | --- | --- |
| Profitable operating company | Start from the share price and a 10% annual reference path. Adjust the forecast using the company's revenue growth, margin change, price relative to operating earnings and share dilution compared with peers. Combine it with a growth-at-a-reasonable-price estimate when the inputs support it. The growth estimate can move the operating forecast by up to 40% of the starting share price. Discount the five-year target at 10% annually. | Check the valuation date, filing, method, and provisional status. A company outside the original healthy, growing research group can have an estimate with weaker supporting evidence. |
| Deposit-taking bank with verified inputs | Start with tangible common equity per share. Project retained earnings and distributions from normalized returns on tangible equity. Discount the five-year terminal price and the intervening distributions separately and add them. | Preferred equity, goodwill and other intangible assets must be accounted for. Missing inputs can prevent a valuation even for a large bank. |
| Other or incomplete | Give the reason, including missing comparable filings, uncertain share basis, or unsupported business economics. A previous verified operating estimate may still be available on its original date. | The company can still have financial statements, price data, sector multiples, and user scenarios. |

A share with $100 of estimated fair value has an $80 entry ceiling. At $80 the discount is 20% and the upside to fair value is 25%. The company page and the Underpriced screener identify the comparison close. The screener applies additional size, growth and eligibility filters. Its list can be much smaller than the number of valued companies.

Company pages, comparisons, Portfolio Analyzer, exports, embeds, the public API and MCP use the same published record. For programmatic use read `officialValuation.status`, then its value, date and method or its reason. `operatingValuation` and the deprecated `operatingValuationShadow` are compatibility fields for operating-company details. Amber's API policy requires at least 90 days' notice for an announced retirement. User-edited assumptions, saved theses, alerts against those theses, and reverse DCF each answer a separate question. Resetting the official scenario restores the dated estimate.

## How a filing qualifies

Amber requires a dated filing, comparable financial periods, a verified listed share class and a matching market close.

- **Operating income.** If the standard subtotal is missing, Amber follows the calculation referenced or embedded in the filing. It reconciles pretax income, identified nonoperating items and their component amounts to the original consolidated statement for both periods, allowing for the issuer’s rounding. For newly discovered calculations it verifies the consolidated revenue line used for growth and margins. A mixed expense that cannot be separated can keep a company unvalued.
- **Common stock.** The filing cover can distinguish a direct common listing from notes or a separately listed preferred security. For a single listed preferred series, Amber requires a filed preferred claim no larger than 5% of common market cap. This is a coverage safeguard. Ambiguous instruments, unverified preferred claims and unresolved common classes still require separate evidence. Both periods’ earnings and diluted EPS must corroborate a unit correction. A split after period end also needs matching exchange price history.
- **Foreign statements.** Amber reads timely 20-F, 40-F and interim 6-K filings. It can join earnings and per-share tables in consolidated quarterly statements, matching their dates, currencies, units and diluted EPS. It verifies the listed receipt ratio against the filing and converts both periods using the same dated USD exchange rate. If the index mixes an ADR price with ordinary shares, a separate dated filing must reconcile issued shares, treasury shares and voting rights. A fair value can qualify while balance-sheet health or shortlist eligibility remains unverified.

Amber calculates headline market cap by multiplying the listed price by outstanding shares expressed in that security’s units. Filing history and per-share forecasts use the applicable period’s diluted shares in the same units. The share registry records each corrected issuer, receipt ratio, outstanding-share measurement date, publication date and filing links. GSK, Haleon, JD.com, KE Holdings, Li Auto, Tenaris and TIM Brasil needed receipt conversions. Embraer’s November 16 ADS split changed each receipt from four ordinary shares to one. Rio Tinto’s group cap includes its two economically equivalent listed classes. Sandisk’s annual, trailing and quarterly denominators reflect its eight-for-one split when paired with a post-split quote. [Listed-share evidence](../src/data/verified-listed-shares.json) · [Split evidence](../src/data/verified-share-splits.json)

## What the historical tests support

On 80 matched large-company observations across eight overlapping dates, the operating candidate's average absolute five-year price error was $64.58 per $100 of starting price, versus $78.92 for fixed 8% annual growth and $73.50 for 10%. The five-largest-company subset also favored the model. The separate test of individual stock picks was mixed. The expanded set of peers and companies has less historical evidence than the original group. [Operating research decision and evidence](VALUATION_RESEARCH_PLAN.md)

The bank method qualified 13 of 35 candidate observations, covering two surviving banks across seven overlapping dates. The equal-date absolute errors per $100 of starting price were $34.14 for Amber, $50.59 for 8% growth, $58.66 for 10%, and $46.51 for constant tangible book. This test compares future prices and excludes dividends. The small, survivor-selected sample and lack of independent corporate-action reconciliation limit what it says about other banks. [Bank inputs and scored observations](../research/valuation/bank-largecap-development-receipt.json)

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
