# Five-year valuation of loss-making software companies (2017 continuation study)

**Verdict: Keep in research.** Replacing year-5 accounting inputs with actuals barely changed prior DCF errors, confirming the gap lives in post-year-5 continuation value. Extending growth persistence and peer cash conversion improved all 12 forecasts on the untouched June 2017 cohort ($215.36 -> $188.47 MAE), but still underestimated every endpoint and lost to flat price ($131.97), 10% growth ($107.76), and peer EV/sales ($142.22).

## Part 1: Retrospective year-5 error attribution

On the previously scored May 2015 and March 2021 cohorts, we substituted reported year-5 sales, economic cash flow (operating cash flow less ordinary CapEx, capitalized software, and SBC), and GAAP diluted shares into the combined DCF individually and together (MAE per $100 of entry price, matched issuers):

| Fifth-year inputs supplied | May 2015 (8 firms) | March 2021 (20 firms) |
| --- | ---: | ---: |
| Original forecast inputs | $436.59 | $41.06 |
| Reported sales only | $438.26 | $42.64 |
| Reported economic cash flow only | $433.67 | $41.03 |
| Reported diluted shares only | $438.03 | $44.63 |
| All three reported inputs | $437.48 | $44.87 |

- **Takeaway:** Even perfect year-5 numbers failed to close the price gap. At Salesforce ([FY2020 filing](https://www.sec.gov/Archives/edgar/data/1108524/000110852420000014/0001108524-20-000014-index.html)), modeled price was $17.05 ($17.53 with actual sales, $21.27 with actual cash flow, $12.52 with 850M diluted shares, $15.97 with all three) vs. a $171.33 close. The model assigned almost no value to cash flows beyond year 5.
- **Scope limits:** 6 earlier and 12 later firms lacked standalone year-5 filings (mostly acquisitions/cancellations). Loss-year GAAP diluted shares can exclude dilutive awards, and the joint row deducts SBC economically while using actual shares, so read single-input rows alongside it.

## Part 2: June 2017 to June 2022 continuation test

### Protocol (frozen before reading June 2022 outcomes)

- **Sample:** June 30, 2017 close for US members of Scale Venture Partners' May 2015 SaaS roster (10-K within 185 days, comparable sales, verified close, >= $1B equity on weighted-average basic shares). Nonpositive operating or net income issuers are scored; profitable members serve as peers. Cash proceeds from exits stay idle.
- **Continuation-only change:** Keep the original DCF's first 5 years, financing rules, 11% discount rate, and 2.5% perpetual growth rate. Change two continuation inputs using formation-date data only:
  - **Growth persistence (years 6 to 15):** Across roster companies with 3 comparable revenue years and prior growth >= 10%, take the cross-sectional median of `(latest growth - 2.5%) / (prior growth - 2.5%)`, bounded to `0.50` to `0.95`, fading excess growth through year 15.
  - **Cash conversion:** Take the profitable-peer median of `(operating cash flow - CapEx - SBC + after-tax debt interest allowance) / gross profit` (bounded to 0% to 100%), apply it to each company's own gross margin (or peer median if undisclosed), and ramp unlevered cash margin to that target over 5 years.

### Results

Of 44 roster names, 28 had usable filings and verified prices, 20 met the $1B cap floor, 8 profitable peers set benchmarks, and 12 loss-making issuers qualified. Formation inputs implied 81.8% annual excess-growth persistence (~3.5-year half-life) and an 8.9% peer cash-conversion ratio (yielding 4.3% to 7.2% mature FCF margins, reflecting peers still investing heavily).

All 12 outcomes resolved (including cash acquisitions of [Cornerstone OnDemand](https://www.sec.gov/Archives/edgar/data/1401680/000119312521300082/d241649d8k.htm) and [Proofpoint](https://www.sec.gov/Archives/edgar/data/1212458/000119312521261338/d219408d8k.htm); zero cancellations):

| Forecast | Mean error | Median error |
| --- | ---: | ---: |
| Original operating DCF | $215.36 | $151.46 |
| Revised continuation value | $188.47 | $129.60 |
| Flat price | $131.97 | $69.72 |
| 10% annual price growth | **$107.76** | **$50.67** |
| Peer EV/sales | $142.22 | $126.45 |

- **Diagnostic notes:** The revision improved all 12 forecasts over the original DCF but still underestimated all 12 endpoints and beat the 10% path only on Benefitfocus. Ten issuers recurred from earlier cohorts; on the 2 issuer-disjoint names (Benefitfocus and New Relic), mean error was $34.34 vs. $92.17 for 10% growth (too small to generalize).
- **Decision:** Mapping contemporaneous profitable peers' low current cash conversion (8.9%) to mature margins is not a sufficient fix, and the joint test cannot separate growth-duration gains from cash-conversion gains. No production models, scenario weights, or Anthropic assumptions were changed.

## Replay

Run from the repository root:

```sh
python3 scripts/valuation-cloud-continuation.py        # Part 1 attribution
python3 scripts/valuation-cloud-continuation.py freeze # Part 2 formation-only forecast
python3 scripts/valuation-cloud-continuation.py score  # Part 2 outcome comparison
```

Frozen verification digests:
- Formation-only forecast (before endpoint quote query): `5ce621e258ce6592330dd0cf6bd65934cc25ec72ba0d9deffc6217a6edc6e362`
- Split archive (all 12 share factors = 1): `fe9c17b28246ec2355fd84aede0960c610263e875022222b817907f0c0c8ed74`
