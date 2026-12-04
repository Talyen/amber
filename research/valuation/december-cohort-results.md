# Long-horizon valuation checks, December 3, 2026

## Large profitable operating companies

Amber beat 10% annual price growth on mean seven-year error by $1.76 per $100 of starting price. That result came from one formation date. Removing Gilead, where Amber improved most, gives $145.66 for Amber and $145.52 for the benchmark. The three- and five-year means favored the benchmark. These results support showing the benchmark alongside the operating estimate. They provide little evidence for a general premium or discount.

| Horizon | Forecasts | Distinct issuers | Mean absolute error, Amber | Mean, 10% growth | Median, Amber | Median, 10% growth | Issuers where Amber was closer |
|---|---:|---:|---:|---:|---:|---:|---:|
| 3 years | 75 | 37 | $32.88 | $31.85 | $21.71 | $22.38 | 18/37 |
| 5 years | 75 | 37 | $74.90 | $70.15 | $55.08 | $56.06 | 15/37 |
| 7 years | 25 | 25 | $143.12 | $144.87 | $62.47 | $59.44 | 14/25 |

Each error is the absolute gap between forecast and terminal value per $100 of entry price. The same issuer can appear in several entry windows. We average its errors first, then weight issuers equally. Actuals track the value of one original share including mandatory spin-offs and stock splits. Ordinary and special cash dividends are excluded. The 25 largest qualifying issuers at each of September 2014, June 2020 and March 2021 came from reconstructed ETF holdings with the required filings and prices. The two later seven-year forecasts mature in 2027 and 2028. This retrospective comparison uses dates previously studied. Its results apply to that covered universe.

| Requested company present in this sample | 3-year error, Amber / 10% | 5-year error, Amber / 10% | 7-year error, Amber / 10% |
|---|---:|---:|---:|
| Apple | $33.10 / $35.58 | $53.27 / $57.30 | $320.34 / $366.91 |
| Amazon | $71.54 / $73.38 | $166.74 / $135.25 | $878.92 / $823.93 |
| Microsoft | $36.85 / $35.72 | $80.75 / $75.42 | $413.51 / $413.24 |
| Broadcom | $157.96 / $152.76 | $522.40 / $506.49 | — |

The other seven requested names fall outside these historical top-25 samples. The [full result](december-cohort-results.json) includes all 175 observations, per-issuer errors at each horizon, forecasts and actuals. [Frozen forecasts](large-company-frozen.json) · [Terminal closes and corporate actions](large-company-outcomes.json)

## Loss-making software companies

Using sales efficiency to extend or shorten the growth forecast increased average five-year error by $4.14 per $100 against the existing discounted cash flow model. The adjustment helped six of 12 issuers. It helped most at LivePerson, where both models overestimated the outcome. Removing LivePerson increased the disadvantage to $6.07. The existing model also had lower mean and median error than both external benchmarks in this cohort. Retain it as the candidate for further testing.

| Five-year method | Mean absolute error | Median absolute error |
|---|---:|---:|
| Existing continuation DCF | $69.53 | $41.44 |
| DCF with sales-efficiency adjustment | $73.67 | $50.11 |
| Entry price growing 10% annually | $86.42 | $74.54 |
| Profitable peers’ enterprise value/revenue | $109.29 | $119.50 |

We reconstructed 25 of the 44 issuers from a historical software roster at June 28, 2019. Of 18 with estimated capitalization of at least $1B, six profitable issuers supplied peer inputs and 12 had an operating or net loss. Capitalization used entry price and filed basic weighted-average shares. The rule scales the persistence of excess revenue growth after year five by incremental gross profit relative to prior-year sales and marketing expense. The first five years of cash needs and dilution are identical in both DCFs. The estimate uses reported revenue and gross profit. ARR and retention were outside this test.

We observed June 28, 2024 closes for eight issuers. For the other four we used the agreed cash per share and held it without interest through the endpoint. The outcomes include all 12 eligible issuers. [Cornerstone](https://www.cornerstoneondemand.com/company/news-room/press-releases/clearlake-capital-completes-acquisition-of-cornerstone-ondemand/) · [New Relic](https://newrelic.com/press-release/20231108) · [Proofpoint](https://www.proofpoint.com/us/newsroom/press-releases/thoma-bravo-completes-acquisition-proofpoint) · [Zendesk](https://www.sec.gov/Archives/edgar/data/1463172/000114036122042681/brhc10044488_8k.htm)

The [formation inputs](sales-efficiency-inputs.json) document every included filing, workbook hash, price query and exclusion. The [forecasts](sales-efficiency-frozen.json) were committed before the [outcomes](sales-efficiency-outcomes.json) were collected. From the repository root, run `python3 scripts/valuation-score-december-cohorts.py` to reproduce both scorecards from the saved evidence.
