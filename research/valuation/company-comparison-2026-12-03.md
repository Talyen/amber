# Fair value and sensitivity to operating assumptions

December 3, 2026 review. Values are US dollars per listed share. The operating model discounts the five-year target at 10% annually. The official dates below identify the actual forecast used for each issuer. Anthropic uses a separate research scenario dated December 3 with a September 2031 endpoint.

| Company | Model date | Fair value | Five-year target | Largest tested changes in fair value, per share |
|---|---|---:|---:|---|
| Nvidia (NVDA) | 2026-12-01 | $343.90 | $553.85 | flat sales per day −$213.11, 10% lower closing price −$24.27, flat operating margin −$3.62 |
| Micron (MU) | 2026-12-02 | $1,600.90 | $2,578.26 | flat sales per day −$799.53, flat operating margin −$217.37, 10% lower closing price −$119.02 |
| SanDisk (SNDK) | 2026-12-02 | $217.93 | $350.99 | flat sales per day −$115.71, flat operating margin −$67.78, 10% lower closing price −$21.75 |
| TSMC (TSM) | 2026-12-02 | $558.54 | $899.54 | flat sales per day −$250.71, 10% lower closing price −$55.15, flat operating margin −$26.78 |
| Broadcom (AVGO) | 2026-12-02 | $553.22 | $890.97 | flat sales per day −$238.00, flat operating margin −$70.87, 10% lower closing price −$31.53 |
| Alphabet Class A (GOOGL) | 2026-12-01 | $324.53 | $522.65 | flat sales per day −$92.23, 10% lower closing price −$23.43, flat operating margin −$20.59 |
| Meta (META) | 2026-12-01 | $540.81 | $870.98 | flat operating margin +$216.26, 10% lower closing price −$50.48, flat sales per day −$41.77 |
| Amazon (AMZN) | 2026-12-02 | $312.02 | $502.52 | flat operating margin −$113.10, flat sales per day −$36.82, 10% lower closing price −$30.28 |
| Microsoft (MSFT) | 2026-12-02 | $468.03 | $753.77 | flat sales per day −$105.11, 10% lower closing price −$34.86, flat operating margin −$11.89 |
| Apple (AAPL) | 2026-12-02 | $301.42 | $485.44 | flat sales per day −$51.83, 10% lower closing price −$23.21, flat operating margin −$11.72 |
| Anthropic (ANT), research base | 2026-12-03 | $106.08 | $179.34 | Paid usage growth ±10 points gives $52.50–$185.33, unit price change ±5 points gives $56.95–$172.87, non-serving compute growth ±10 points gives $69.65–$128.69 |

For each operating company, four independent reruns change one input in its complete, dated peer universe. Flat sales holds current daily revenue equal to prior-year daily revenue while preserving current margin. Flat operating margin restores the prior-year operating margin at current sales. Flat diluted share count sets current diluted shares equal to the comparable prior period. The price test lowers the starting quotation and corresponding market cap by 10% with financials fixed. Each rerun recomputes growth signals, price multiples, peer statistics, and the final blend. The table ranks the three largest absolute effects among those specific tests. Signed changes are independent and do not add up to fair value. A positive flat-margin result for Meta indicates that the reported margin decline reduced its estimate. Starting share price enters the operating model directly.

TSMC's calculations translate Taiwan-dollar financials to US dollars, with five ordinary shares per NYSE depositary share. The quarter's diluted weighted-average share count corresponds to 5.18639B depositary shares. The $558.54 estimate and $899.54 target are both per depositary share. [TSMC financial exhibit](https://www.sec.gov/Archives/edgar/data/1046179/000104617926000801/a2026q3consolidatedreport-.htm) · [Depositary ratio in the annual filing](https://www.sec.gov/Archives/edgar/data/1046179/000162828026025362/tsm-20251231.htm)

Anthropic's three scenarios are $0, $106.08 and $380.42 per common share today and $0, $179.34 and $615.80 in September 2031. The base scenario assumes $432B in year-five revenue. Its sensitivities perturb gradual growth assumptions in the company-specific cash-flow model. They have different units and shock sizes from the operating-company tests. [Anthropic assumptions](anthropic-compute.md)

To replay the ten operating-model comparisons, run `node --experimental-strip-types scripts/valuation-company-sensitivities.ts <Dec-1-qualified-formation-inputs.json> <Dec-2-operating-inputs.json> <output.json>` from the repository root. The script verifies both input digests and checks every unperturbed five-year price against its published target before producing the sensitivity file. For Anthropic, run `python3 scripts/valuation-anthropic-compute.py`.
