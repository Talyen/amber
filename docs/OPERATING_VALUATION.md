# Amber's standard valuation

Amber publishes one official valuation per issuer and listed share class, in USD per share. Each record reports three numbers:

- **Five-year target:** expected share price five years from the valuation date.
- **Fair value:** the target discounted back to the valuation date (plus the present value of projected distributions where modeled).
- **Entry ceiling:** the highest price that offers a 20% discount to fair value.

If Amber cannot verify the required inputs, it publishes the reason instead of an estimate.

Price comparisons use one shared formula across the product:

- `Discount = 1 - (price / fair value)`
- `Upside = (fair value / price) - 1`

For example, a $100 fair value sets an $80 entry ceiling (a 20% discount and 25% upside to fair value).

Company pages, the Underpriced screener, Compare, Portfolio Analyzer, exports, embeds, the public REST API, and MCP all read the same published snapshot. Company pages also show the **implied five-year IRR** at the comparison close (including projected dividends for banks) and a **fundamental sensitivity range** from operating and discount-rate shocks. The Underpriced screener applies additional size, growth, and eligibility filters, so its list is smaller than the full set of valued companies. User-edited scenarios, saved theses, thesis alerts, and reverse DCF answer separate questions; resetting the official scenario restores the dated published estimate.

## Valuation methods

| Business type | Method | Primary inputs |
| --- | --- | --- |
| Profitable operating company | Operating and growth blend | Share price, revenue growth, operating margin change, price/EBIT, dilution, peers |
| Deposit-taking bank | Tangible book and ROTCE | Tangible common equity, normalized ROTCE, common dividend payout |
| Other or incomplete | Unvalued (reason published) | Prior dated operating estimate may still be shown if available |

### Profitable operating companies

1. Start from the current share price on a 10% annual reference path.
2. Adjust the five-year forecast using revenue growth, operating margin change, price relative to operating earnings, and share dilution compared with peers.
3. Blend with a growth-at-a-reasonable-price estimate when inputs support it (capped at 40% of the starting share price).
4. Discount the five-year target at 10% per year to get fair value.

The target treats 10% as share-price growth, so a dividend payer's estimate leaves its dividends out. Counting them inside the 10% [failed its registered test](../research/valuation/dividend-return-study.md), so the forecast is unchanged.

Check the valuation date, source filing, method, and provisional flag. Companies outside the original large, growing research group have thinner historical evidence.

**Acquired growth:** A comparison is flagged when cash paid for businesses over twelve months, or the increase in goodwill, reaches 20% of total assets at the prior-year period end. It is also flagged when goodwill rose by 20% of opening assets [during the prior period](../research/valuation/acquisition-window-study.md), which then holds only part of the acquired sales. Amber then reads pro forma revenue from the company's five latest filings and removes the purchased part of reported growth from the forecast. Shares issued for the deal are not counted as dilution up to that amount. `materialAcquisition` publishes the comparison dates and, when the filings support it, `proFormaGrowth`. Without that field the forecast still counts purchased sales as organic, and Amber says so beside the estimate. An absent `materialAcquisition` means no such deal was found in the tagged data, which can miss untagged deals and foreign filings. The historical test [passed narrowly and depends on one deal](../research/valuation/pro-forma-growth-study.md).

**Several share classes:** Amber values a company with unlisted common classes only when the filed diluted count includes them. Either the listed class's diluted shares and earnings per share must account for all net income in both periods, or the diluted count must be 95% to 125% of every class counted on the filing cover. The cover must also name every security the SEC lists for the company. Otherwise the estimate is withheld.

**Outside owners:** Operating income excludes the share of profit that belongs to outside owners of subsidiaries (noncontrolling interests), because the share price buys only the parent's part. When a diluted share count already assumes those owners swap into listed shares, Amber avoids counting them twice. Estimates from foreign filings or earnings releases still use consolidated operating income. The rule [passed its registered test](../research/valuation/noncontrolling-interest-study.md) with a small improvement.

### Deposit-taking banks

1. Start from tangible common equity per share. Preferred equity, goodwill, and other intangibles must all be verified (preferred equity can be reconciled from total equity minus unambiguous common components when corroborated by disclosures; goodwill plus finite-lived intangibles are accepted when indefinite-lived intangibles are absent).
2. Project earnings from normalized return on tangible common equity (ROTCE). Returns move toward 11%, with 35% of the starting gap left in year five. The rest keeps fading at the same rate and is valued that way in the terminal price. The rate was [measured on bank filings](../research/valuation/bank-return-persistence-study.md), without using stock prices. A higher rate fitted on more years [failed its registered test](../research/valuation/bank-return-persistence-pooled-study.md).
3. Estimate the common dividend payout from three fiscal years of cash common dividends divided by combined common earnings, falling back to 45% when filings lack a complete, valid ratio. Retain capital for growth before paying dividends.
4. Discount the five-year terminal price and interim distributions separately, then add them.

Estimates before `bank-equity-v3` moved every bank to 11% in a straight line. They carry no `franchiseRotcePersistence` value and replay with that schedule. Optional model parameters also support through-the-cycle credit provision adjustments, and buyback accretion or dilution relative to tangible book value. Missing equity or intangible inputs can withhold a valuation even for a large bank.

### Unvalued companies and challenger models

When comparable filings, share basis, or business economics cannot be verified, Amber withholds the estimate and records the reason. Financial statements, price history, sector multiples, and custom user scenarios remain available.

Dedicated challenger engines for REITs (`reit-ffo-v1`), insurers (`insurer-roe-v1`), unprofitable high-growth issuers (`growth-bridge-v1`), and nuanced operating companies (`operating-nuanced-v2`) are kept in the code for research and tests. None has passed validation, and the scheduled refresh publishes only the operating and bank models.

## Reading the API

For programmatic access, read `officialValuation.status`, then use its value, date, and method (or its `reason` when unavailable). `operatingValuation` and the deprecated `operatingValuationShadow` remain as compatibility fields for operating-company details. Amber gives at least 90 days' notice before retiring any public API field.

## Filing and share-basis rules

Every published estimate requires a dated filing, comparable financial periods, a verified listed share class, and a matching market close.

- **Operating income and revenue:** If SEC Company Facts omits a filed periodic accession, Amber supplements that accession from the filing's verified XBRL instance (`_htm.xml`) using the same standard US GAAP tags. If the standard operating income subtotal is missing, Amber follows the filing's own calculation and reconciles pretax income and nonoperating items back to the consolidated statement for both periods (within issuer rounding). Ambiguous lines are excluded unless their itemized breakdown has been reviewed (currently IBM's "Other (income) and expense"). When a US GAAP filing reports competing revenue figures, Amber uses the line tied to operating income on the primary income statement, or withholds the estimate if unresolved. Pass-through custodial client funds (`FundsHeldForClients`, `CustomerFunds`, `FundsPayableToCustomers`) do not classify an operating company as financing-exposed.
- **Share class, units, and splits:** Amber separates direct common listings from nonconvertible debt notes (including issuer-prefixed, series-prefixed, floating-rate, and par-value-suffixed debt titles whose issuer prefix matches the cover registrant) and preferred stock. A single listed preferred series is allowed only when its filed claim is at most 5% of common market cap. Any unit or split adjustment must reconcile with reported earnings, diluted EPS, and exchange prices across both periods. For multi-class issuers that report diluted shares by class, Amber uses the listed class count only when consolidated net income divided by that count matches reported diluted EPS in both periods (for example, Visa's as-converted Class A count).
- **Foreign filings and ADRs:** Amber reads timely 20-F, 40-F, and interim 6-K filings, verifies depositary receipt ratios against the filing, and translates both comparable periods using the same dated USD exchange rate. If an index mixes an ADR price with ordinary shares, a dated filing must reconcile issued shares, treasury shares, and voting rights.
- **Untagged bank intangibles:** JPMorgan and Wells Fargo print other intangible balances without XBRL tags. Amber uses reviewed figures keyed by filing accession in [`verified-bank-intangibles.json`](../src/data/verified-bank-intangibles.json) while tagged goodwill matches, and withholds new filings until reviewed.
- **Share registries:** Headline market cap multiplies the listed price by outstanding shares in that security's units; per-share forecasts use diluted shares in the same units. Verified receipt conversions, post-split denominators, dual-class adjustments, and special filing cases (such as TSMC's 20-F/6-K ADS translation and Anthropic's IPO prospectus) are tracked in [`verified-listed-shares.json`](../src/data/verified-listed-shares.json) and [`verified-share-splits.json`](../src/data/verified-share-splits.json).

## Historical test summary

All errors below are mean absolute five-year share-price errors per $100 of starting price, measured against fixed-growth baselines on point-in-time filings.

| Cohort | Sample | Model MAE | Baseline MAE | Notes and evidence |
| --- | --- | ---: | ---: | --- |
| Large operating companies | 80 matched obs. (8 overlapping dates) | $64.58 | $73.50 (10%) / $78.92 (8%) | Top-5 subset also favored the model; individual stock picks were mixed. [Research decision](VALUATION_RESEARCH.md) |
| Large-cap banks | 18 of 56 obs. (3 banks, 7 June dates 2015 to 2021) | $25.35 | $29.56 (straight-line fade) / $29.45 (fixed payout) | Equal weight per date and bank; only 2 banks had enough dividend history to change forecasts. [Receipt](../research/valuation/bank-largecap-development-receipt.json) |
| Regional banks (KRE) | 10 matched obs. (June 2020 to June 2025) | $62.86 | $63.43 (straight-line fade) / $69.04 (fixed payout) | The measured fade was closer in 5 of 10; the gain is too small to count as evidence on its own. [Panel](../research/valuation/bank-regional-development-panel.json), [receipt](../research/valuation/bank-regional-development-receipt.json) |

**Limits to keep in mind:** Small samples, overlapping formation dates, incomplete filing coverage, and a single regional-bank formation date limit generalization. Both bank tests score share prices alone and exclude dividends from realized outcomes.

To reproduce either bank benchmark, pass its panel file and an output path to `node --experimental-strip-types scripts/valuation-bank-benchmark.ts`. `scripts/valuation-bank-panel.py` rebuilds the large-cap panel from saved SEC and price files.

## Rules for changing the method

- **Keep roles separate:** Calculators compute estimates, selection rules map business types to methods, and pages only read published snapshots. Keep one official answer per security.
- **Keep definitions stable:** The five-year target is always price per share (track dividends separately when scoring total returns). Fair value always discounts the target at the stated hurdle rate, documenting terminal and distribution components separately where both are modeled.
- **Use one price comparison:** Always compute discount and upside with the shared formulas, keep the original close and date, and only update comparisons against newer quotes after identity and split checks.
- **Require pre-registered evidence:** Any new method needs a distinct economic rationale, obtainable inputs, a selection rule documented before seeing outcomes, and point-in-time historical tests. Compare matched five-year errors against 8% and 10% paths, report the largest issuers and 20% discount calls separately, and disclose missing outcomes, delistings, mergers, and repeated issuers. Run `pnpm valuation:coverage` to prioritize coverage gaps.
- **Publish atomically:** Identical inputs must reproduce identical output. A failed refresh leaves the last verified snapshot in place with its original date.

## Publication and recovery

The [hosted valuation refresh](../.github/workflows/valuation-refresh.yml) collects the listed Amber universe, SEC filings, and exchange closes, runs and validates the operating and bank models, and publishes a combined snapshot to the `valuation-data` branch. The app reads this snapshot through cached fetches and also bundles verified data in releases for recovery. Publication and lookup run without Neon. GitHub caches the hosted file for five minutes in each region, so if Amber still serves the earlier snapshot after that, the workflow purges it again before reporting a failure.

If a price provider omits a closing quote on a repeat run, Amber can reuse a previously verified close only for the exact same session, filing, and security after rechecking listing and split history.

### Roll back a bad publication

The `valuation-data` branch keeps `latest.json`, `previous.json`, and the matching compressed inputs (`operating-inputs.json.gz`, `bank-inputs.json.gz`). To roll back:

1. Start from a clean checkout of `valuation-data` and verify the date and contents of the known-good snapshot.
2. Restore both `latest.json` and the two compressed input files from that same commit (so replay stays intact).
3. Commit and push normally.
4. Refresh the product caches used by the scheduled job and verify the company and screener endpoints against the restored file.

### Replay a publication

From a clean app checkout at the generating revision (identified in the workflow run), with Node 24 and Git installed:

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

The verifier checks every field and sign within an absolute and relative tolerance of `1e-12` for cross-platform floating-point differences.

For the archived research cohorts, see the [research recovery guide](VALUATION_RESEARCH_RECOVERY.md).
