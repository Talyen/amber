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

Stock discovery results were mixed. In 16 same-size large-company picks, the capped blend found five major winners, while growth alternatives and the capitalization control found six each.

The five-year capped operating and growth blend is the primary price candidate. Its development error was lower than the 8% and 10% fixed-growth controls, while same-size stock selection was mixed. Giving each issuer one weight reduced its five-year advantage over fixed 10% from 8.91 to 4.96 points. A 1996–2001 replay favored fixed 10%. The results should be read with their sample, coverage and date limitations.

At three years the operating model was the leading modern development candidate, with 50.91 points of error versus 54.86 for fixed 10%. Removing NVIDIA reduced the advantage to 0.82 points. Fixed 8% led three small older comparisons. Seven-year evidence remains exploratory.

Growth scenarios and incremental margin approaches qualified for independent review in development. Wider parameter sweeps and adaptive style selection did not show durable improvement. Ranking and price-error findings measure different outcomes and are reported separately.

## Published company calls

The December 1, 2026 release valued 57 companies. Forty had formation market capitalizations of at least $100 billion. Eleven of those 40 traded at least 20% below the model’s snapshot-date fair value. Ten also had positive historical revenue CAGR in Amber’s December 2 index: NVDA, AVGO, MU, AMAT, LRCX, NFLX, ANET, APH, APP and STX. REGN met the price threshold with negative revenue CAGR. The NVDA and AMAT estimates used provisional earnings. [Published valuation snapshot](../src/data/generated/operating-valuation.json)

At the December 2 close, 13 of the 40 prices were below their December 1 entry ceilings. ADI and TXN crossed the threshold, and 11 of the 13 had positive revenue CAGR. This next-close comparison holds the prior estimates fixed and assumes comparable per-share units. The registered December 1 calls remain frozen. Accuracy and subsequent outperformance require realized outcomes.

## Economic rationale

Academic research motivates the hypotheses, while Amber's forecasts still require their own matched company tests.

| Hypothesis | Use | Primary research |
| --- | --- | --- |
| Price and sustainable earnings matter | Compare price with normalized or forward earnings, allowing for growth and financing. | [Lakonishok, Shleifer and Vishny](https://doi.org/10.1111/j.1540-6261.1994.tb04772.x), [Frankel and Lee](https://doi.org/10.1016/S0165-4101(98)00026-3) |
| Profitability and reinvestment can contain information | Test gross profit, cash profitability and returns on new investment. | [Novy-Marx](https://doi.org/10.1016/j.jfineco.2013.01.003), [Ball and coauthors](https://doi.org/10.1016/j.jfineco.2016.03.002) |
| Growth and margins can revert | Challenge long-run sales and margin projections and reconcile earnings, cash, investment and shares. | [Chan, Karceski and Lakonishok](https://www.nber.org/papers/w8282), [Fama and French](https://doi.org/10.1086/209638) |
| Repeated selection can overstate an apparent edge | Register candidates, track trials, consider overlapping windows and retain independent outcomes. | [Harvey, Liu and Zhu](https://www.nber.org/papers/w20592), [McLean and Pontiff](https://doi.org/10.1111/jofi.12365) |

The [largest-company registration](../research/valuation/fair-value-largest-company-registration.json) describes selection and sensitivity rules. Its [receipt](../research/valuation/fair-value-largest-company-receipt.json) pins the detailed score in the private archive.

These papers provide economic context. Their portfolio-level results do not establish the accuracy of any particular company estimate.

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
