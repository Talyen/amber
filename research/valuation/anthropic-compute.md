# Anthropic common-share valuation, December 3, 2026

Anthropic's base scenario values a common share at **$106.08 on December 3, 2026** and **$179.34 on September 30, 2031**. The December 3 close was $121.04. Reaching the base target from that price implies 8.5% annual appreciation over 4.82 years, assuming zero dividends. A simple 10% annual price-growth benchmark reaches $191.70. This is a prospective research estimate. Its forecast accuracy can be evaluated as operating results and prices become available. [December 3 closing-price series](https://query1.finance.yahoo.com/v8/finance/chart/ANT?period1=1796083200&period2=1796342400&interval=1d)

| Scenario | Dec 3 value per share | Sept 2031 value per share | Year-five revenue | Year-five free cash flow | External funding through year five |
|---|---:|---:|---:|---:|---:|
| Stress | $0 | $0 | $109B | −$40B | $52B required |
| Base | $106.08 | $179.34 | $432B | $108B | $0 |
| Upside | $380.42 | $615.80 | $754B | $259B | $0 |

The scenarios have no assigned probabilities. In stress, the opening cash runs out during the year ending September 2030. The $52B is the amount needed to keep operating through year five. Even assuming investors provide it, the modeled cash flows leave no residual for common shares. Renegotiation of contracts, a sale or an early wind-down could yield a different recovery.

## What moves the estimate

The following revaluations change one base assumption at a time. For operating growth rates, the change applies to the year-one and year-five anchors and fades to zero by year ten. The effects overlap.

| Assumption | Change from base | Current value at lower assumption | Current value at higher assumption |
|---|---:|---:|---:|
| Annual paid volume growth | ±10 percentage points | $52.50 | $185.33 |
| Annual change in realized price per unit | ±5 points | $56.95 | $172.87 |
| Annual growth in training and other non-serving compute spend | ±10 points | $128.69 | $69.65 |
| Discount rate | ±1.5 points | $135.65 | $85.52 |
| Annual subscription revenue growth | ±10 points | $96.80 | $120.58 |
| Annual serving-cost reduction per unit | ±5 points | $98.77 | $111.31 |
| Share of delivered capacity usable for actual workloads | ±10 points | $104.99 | $106.97 |

**What the market price requires.** Holding the remaining base assumptions fixed, the $121.04 close requires annual paid-volume growth about 2.2 percentage points above base at both early anchors. That produces $455B of year-five revenue, compared with $432B in base. The $83 IPO price requires about $395B under the same exercise. These are two points on a modeled trade-off. Better realized pricing or lower sustained research spend can also support the price.

**Where most of the base value sits.** At September 2031, the model has $399B of cash including option proceeds and $2.89T in discounted cash flows from subsequent years. Those future operations account for 88% of equity value. The base projection reaches $884B of annual revenue in 2036 and a 31% free-cash-flow margin that year. A business that reaches the 2031 sales target and then stalls would be worth considerably less.

## From reported usage to forecast cash flow

For the nine months to September 2026, consumption accounted for $26.306B of $33.242B revenue. Subscriptions supplied the remaining $6.936B. Total cost of revenue was $4.812B, largely customer-serving compute. That yields an 85.5% gross margin and a 90.2% incremental gross margin versus the prior-year nine months. Total compute and infrastructure expense was $18.808B across all workloads. Note 15 allocates research compute to R&D and free usage to sales and marketing. [Anthropic prospectus, operating results and Note 15](https://www.sec.gov/Archives/edgar/data/2130357/000162828026074944/anthropicpbc-424b4.htm)

The model starts with the reported $71B September exit run rate and uses the $81B October observation for the first month. The issuer annualizes recent consumption and subscriptions. Future recognized revenue uses average opening and closing rates over each modeled interval. The nine-month revenue mix supplies the starting split. Paid consumption volume starts at an index of 100 because aggregate comparable paid units and realized price per unit are unavailable. A “unit” represents a constant workload basket. Subscription revenue supplies a separate proxy for subscription workload. October's mix and unit price are held at September levels.

| Annual assumption at year one → year five | Stress | Base | Upside |
|---|---:|---:|---:|
| Existing customers' net paid volume growth | 18% → −4% | 65% → 18% | 85% → 24% |
| Added volume from new customers, relative to opening volume | 18% → 12% | 27% → 13% | 34% → 16% |
| Realized price change per paid consumption unit | −18% → −10% | −12% → −5.5% | −9% → −4% |
| Subscription revenue growth | 20% → 4% | 52% → 16% | 70% → 22% |
| Serving-cost reduction per unit | 12% → 7% | 22% → 12% | 27% → 15% |
| Non-serving compute spending growth | 30% → 10% | 48% → 18% | 58% → 22% |
| Usable share of contracted capacity | 65% | 85% | 95% |
| Discount rate / perpetual growth | 13.5% / 2% | 11.5% / 2.5% | 10.5% / 3% |

Existing-volume growth includes customer expansion and churn. New and existing units have identical assumed economics, so the model identifies only their combined volume effect. The issuer's roughly 900% September net revenue retention described an exceptionally fast-growing customer cohort with plan exclusions. The base assumes 145% first-year dollar retention for modeled consumption customers before new business, calculated as 1.65 times 0.88. This is an underwriting assumption for a different population. The early growth and price assumptions fade toward maturity following the year-ten anchors in the scenario file. [Prospectus, net revenue retention and run-rate definitions](https://www.sec.gov/Archives/edgar/data/2130357/000162828026074944/anthropicpbc-424b4.htm)

**Compute.** Starting serving spend is estimated at 95% of reported cost of revenue per dollar of sales. The model estimates the opening non-serving compute run rate by subtracting serving spend from annualized Q3 total compute. That residual includes training, free usage, and internal workloads. Q3 included $5B of relatively expensive short-term compute, so its annualization is a consequential choice. Each year the company pays the delivered capacity bill plus incremental purchases where required workloads exceed the usable portion. Effective utilization is inferred in dollars at modeled costs. Chip type, actual GPU hours and workload scheduling are unobserved.

**Commitments.** The issuer estimates $900.9B of substantially compute-related obligations, including $70.7B in the first twelve months and $451.6B cumulatively by December 2030. The model distributes each disclosed bucket evenly by month and allocates the remaining $449.3B through December 2045. It assumes the separate $150B–$175B estimated for variable arrangements arrives proportionately, with $162.5B in base. This timing is assumed. Up to $186.2B of the $900.9B has conditions or termination rights. The scenarios assume delivery of the full schedule. The lower post-2030 scheduled payment reflects that allocation, while actual workloads can continue to require increasing purchases. [Prospectus, contractual obligations](https://www.sec.gov/Archives/edgar/data/2130357/000162828026074944/anthropicpbc-424b4.htm)

**Other costs.** The opening recurring non-compute expense ratio uses reported operating expenses after compute, $3.3B in stock compensation and $2.1B in donation matching. The model treats 18% of sales as variable cost, including partner economics, and grows the residual fixed pool separately. It charges 4% of projected revenue for future equity-based compensation on a cash-equivalent basis. It also charges 2% of revenue for other capital needs and 3% of positive incremental sales for working capital. Cash tax is 24% on positive modeled operating profit, with no loss offsets. There is no interest on retained cash, dividend or repurchase. These cost, tax and financing assumptions can differ materially from realized results.

| Year ending September 30, base | Revenue | Serving compute | Other compute demand | Total compute cash paid | Free cash flow | Closing cash before option proceeds |
|---|---:|---:|---:|---:|---:|---:|
| 2027 | $102B | $13B | $37B | $83B | −$17B | $227B |
| 2028 | $164B | $18B | $53B | $138B | −$29B | $199B |
| 2029 | $245B | $25B | $72B | $138B | $20B | $219B |
| 2030 | $339B | $31B | $93B | $144B | $67B | $286B |
| 2031 | $432B | $37B | $112B | $158B | $108B | $393B |

## Cash, dilution and valuation date

The initial $244.6B in cash and short-term investments reflects the September pro forma balance sheet including the final November IPO and fully exercised overallotment. The five forecast periods start October 1, 2026 and align with the first commitment bucket. Intermediate financing and cash requirements are measured annually. Intra-year timing, minimum liquidity requirements and the timing of an actual capacity delivery can increase funding needs. [Capitalization in the prospectus](https://www.sec.gov/Archives/edgar/data/2130357/000162828026074944/anthropicpbc-424b4.htm) · [IPO closing 8-K](https://www.sec.gov/Archives/edgar/data/2130357/000162828026075973/ant-20261119.htm)

The base uses **18.35B economic shares** in year five. It starts with 12.520B post-IPO common equivalents and includes 1.548B for full conversion of the remaining Amazon notes, 1.074B RSUs, 1.774B options, 0.553B of vested charitable matching, 0.847B of assumed external distributions by the public benefit fund and 0.029B of other post-September issuances. Full Amazon conversion is an economic assumption subject to an ownership cap. The same notes incur no second claim on cash. The model assumes full vesting and holder-funded RSU taxes. In-the-money options add $5.16B exercise proceeds. The public benefit fund share assumption and full matching are conservative for existing holders. Future discretionary grants beyond modeled compensation or benefit-fund issuance triggered by stock appreciation could dilute holders further. [Prospectus, capitalization, principal stockholders and public benefit issuances](https://www.sec.gov/Archives/edgar/data/2130357/000162828026074944/anthropicpbc-424b4.htm)

The year-five price equals cash plus the discounted value of subsequent operating cash flows, divided by economic shares, with a zero floor for common equity. External funding, if required, increases shares at assumed issue prices of $41.50, $83 or $124.50 in stress, base and upside. These prices presume access to financing. The continuation calculation projects through September 2046 and capitalizes the following mature year's cash flow. The December 3 value discounts the September 2031 share price to the valuation date. The horizon is five operating years from September 2026 and 4.82 years from the market quote.

Reproduce with `python3 scripts/valuation-anthropic-compute.py`. Run the reconciliation checks with `python3 -m unittest discover -s tests -p test_valuation_anthropic_compute.py`. The adjacent JSON records the full annual projections, market-price hurdles and sensitivity results. The production model continues to withhold an official Anthropic estimate.
