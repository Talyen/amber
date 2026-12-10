# Amber company valuation research

Research closed December 3, 2026 using the historical evidence available at closeout. Amber selected the five-year operating earnings and growth blend for covered issuers and released it in production. It had lower historical price error than the fixed-growth controls on the modern development sample. The evidence for identifying future winners was mixed, and independent outperformance remains unverified.

## Objective

Estimate future fair value per share for large, profitable operating companies, with emphasis on the most widely followed businesses. Identify companies trading at least 20% below estimated current fair value when the evidence supports it. Assess price accuracy and individual company calls separately. Banks, holding companies, and other specialized structures fall outside the primary research group. Portfolio results are secondary and one-year outcomes carry no model-selection weight.

The production decision uses five years. Three years remains an alternative for future research, and seven years remains exploratory.

## Production model

The primary five-year estimate combines an operating earnings forecast with a growth-at-a-reasonable-price forecast. The growth estimate can move the operating estimate by at most 40% of the initial share price. Amber discounts the future estimate at its stated annual reference rate to express an estimate at the snapshot date. It applies the 20% discount separately to produce an entry ceiling.

The company page, screener, JSON, and MCP use the same dated forecast. Each published record requires matching issuer identity, filing, price and peer inputs. The hosted refresh, publication and rollback are described in [Amber's standard valuation](OPERATING_VALUATION.md).

## Evidence

In eight overlapping modern formation windows, the five-year candidate produced capitalization-weighted absolute price error of 64.58 points of starting price per $100 versus 73.50 for a fixed 10% annual price path and 78.92 for 8%. The comparison includes 80 verified large-company observations. For the five largest eligible companies per date, 38 of 40 observations were available. Error was 65.19 versus 77.57 for the 10% path, and the candidate led in six of eight dates. Overlapping periods and repeated companies reduce the effective sample size. These are development results and do not establish prospective superiority.

Stock discovery results were mixed. In 16 same-size large-company picks, the capped blend found five major winners, while growth alternatives and the capitalization control found six each. Read [the evidence summary](VALUATION_RESEARCH_EVIDENCE.md) before changing model selection.

## Archived independent evaluation protocol

The registered future comparisons are retained for follow-up. Their results were unavailable at closeout. Freeze forecasts and inputs before opening an outcome. Compare original share classes using verified prices and corporate actions. Measure absolute price error on matched companies, weighted by formation capitalization and equally across dates. Report missing observations, overlapping windows, repeated issuers and sensitivity to the largest businesses. Separately compare the 20% discount calls and equal-size selection against the large-company baseline.

| Closing date in UTC | Horizon | Cohort |
| --- | --- | --- |
| 2026-12-31 21:00 | 3 | December 2023 |
| 2026-12-31 21:00 | 5 | December 2021 |
| 2027-01-29 21:00 | 7 | January 2020 |
| 2027-03-31 20:00 | 7 | March 2020 |
| 2027-06-30 20:00 | 5 | June 2022 |
| 2028-06-30 20:00 | 7 | June 2021 |

The [confirmation registration](../research/valuation/fair-value-company-confirmation-registration.json) pins the input hashes for the six cohorts, and the [horizon readout registration](../research/valuation/fair-value-company-horizon-readout-registration.json) specifies the comparisons. A market close and the availability of qualifying public-source evidence are separate events. Record all registered outcomes, including failures, and evaluate each horizon independently. Preserve the original forecasts, source references, custody ledger and first scored result. Future cohorts are not available for development after their outcomes are opened.

The portable private research package retains source inputs, archived evidence, the original research checkout and the custody handoff. Its local archive mode supports continued work without Neon. See [research recovery](VALUATION_RESEARCH_RECOVERY.md).
