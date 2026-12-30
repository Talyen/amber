# Bank return persistence study, December 29, 2026

**Decision:** adopt as `bank-equity-v3`. Both gates in the [registration](bank-return-persistence-registration.json) passed.

## Question

The bank model moved every bank's return on tangible common equity (ROTCE) to 11% by year five and valued it as an 11% bank from then on. That schedule was assumed. Filings show how much of a bank's advantage, or shortfall, is still there five years later.

## Measurement

SEC XBRL frames cover every filer, including banks that later failed or merged. The sample is banks with at least $10 billion of assets. The rate was fitted on formation years 2012 to 2014, then checked on 2015 to 2019. No stock price was used.

| | Formation years | Observations | Banks | Result |
| --- | --- | ---: | ---: | --- |
| Estimate | 2012 to 2014 | 128 | 49 | 35% of the gap to 11% remains in year five |
| Check | 2015 to 2019 | 300 | 82 | ROTCE error falls from 6.05 to 5.55 points |

Error fell in all five check years. The later sample alone would have given 84%, so 35% may be low. It was kept because the registration fixed it. A bank needs filings for five more years to be scored, so banks that disappeared sooner contribute no outcome.

## Rule

ROTCE in year k is 11% + (starting ROTCE - 11%) x 0.35 ^ (k / 5). The gap keeps fading after year five, and the terminal multiple values only what is left each year. Treating the year-five gap as permanent would have overstated strong banks.

## Price check

Errors are per $100 of starting price, with equal weight for each date.

| Panel | Observations | Straight-line fade | Measured fade | Closer |
| --- | ---: | ---: | ---: | ---: |
| Large banks | 18 | $29.56 | $25.35 | 14 |
| Regional banks | 10 | $63.43 | $62.86 | 5 |

The panels are small, had been opened before, and the large-bank panel holds only three banks. The filing evidence is the main reason to adopt.

## Effect on December 28, 2026 estimates

| Bank | Starting ROTCE | Previous fair value | Revised | Close |
| --- | ---: | ---: | ---: | ---: |
| JPMorgan Chase | 21.0% | $162.89 | $171.60 | $311.42 |
| Zions | 16.5% | $57.41 | $59.13 | $56.40 |
| Wintrust | 14.4% | $111.08 | $113.20 | $131.30 |
| Wells Fargo | 13.9% | $55.58 | $56.59 | $79.61 |
| Bank of America | 13.6% | $35.87 | $36.39 | $47.23 |
| First Horizon | 13.0% | $17.06 | $17.26 | $20.44 |

Run [`valuation-bank-return-persistence.py`](../../scripts/valuation-bank-return-persistence.py) with a cache directory to repeat the measurement. The [score](bank-return-persistence-score.json) holds the full output.
