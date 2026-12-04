# Five-year cloud valuation across market cycles

Use the full public SaaS roster published by Scale Venture Partners on May 12, 2015. Form the portfolio at the May 15, 2015 close and score May 15, 2020. This interval ends before the existing March 2021–March 2026 test begins. Within the roster use the original eligibility rules for US listed operating companies, recent annual filings (185 days), $1 billion equity on weighted-average basic shares, and operating or net losses. Use all eligible profitable constituents to set peer margins and enterprise value to sales. Retain acquisitions and failures as original-shareholder outcomes. Hold cash from early exits at face value. Repeat the candidate on the existing 2021 sample as a development check.

## Candidate specified before scoring the earlier cycle

Reuse the original year-five operating DCF. Use these three changes separately and together.

- **Retention.** Use the issuer's latest dated dollar-based net retention or expansion on an existing customer cohort, including churn, contraction and expansion. Count explicit bounds separately and use the disclosed floor when it exceeds 110%. Exclude logo retention, gross renewal rates, metrics that omit departing customers, and measures including new customer sales. The initial revenue growth rate stays anchored to actual sales. Adjust annual growth by half the difference between disclosed net retention and 110%, bounded to ±10 percentage points. Phase the adjustment from zero in year one to full in year four and back to zero in year ten.
- **Incremental gross profit.** If sales increased by at least 5%, compare the incremental gross profit per dollar of incremental sales with the median recent gross margin of contemporaneous profitable peers. Shift the mature operating margin by 35% of this difference, bounding the difference to ±30 points and preserving the original 2–40% terminal operating margin limits.
- **Funding.** Calculate recent cash generation after capital spending and employee equity compensation. Compare that margin with the model's starting after-interest, after-tax operating earnings less its growth reinvestment. Add the difference (capped at ±25% of revenue) to projected cash generation at full strength in year one and fade to zero in year five. The existing cash, debt, tax, and financing-share arithmetic then determines the share price. Treat reported loss-year tax benefits as zero in the model. Exclude acquisitions from ordinary capital spending.

Missing inputs leave that component neutral. Never infer an issuer's retention from sector performance. Report coverage and ablate each change on the same set of issuers. Measure absolute fifth-year price error per $100 of entry price, median error, paired wins and downside/upside coverage. Report comparable revenue growth, operating margin and share growth where measured. Compare with the unchanged model, flat entry price, 10% annual price growth and original peer EV/sales. An improvement suitable for publishing should beat the unchanged model and the two simple price paths across both samples, with sensitivity to extreme observations disclosed.

## Results

Mean absolute fifth-year price error is expressed per $100 of starting share price. Each issuer receives equal weight within its formation date.

| Forecast | May 2015 to May 2020, 14 issuers | March 2021 to March 2026, 32 issuers |
|---|---:|---:|
| Original operating DCF | $296.10 | $54.45 |
| Add customer retention only | $296.09 | $53.23 |
| Add incremental gross profit only | $297.08 | $48.02 |
| Add funding only | $293.77 | $55.16 |
| All three inputs | $295.57 | $47.09 |
| Flat share price | $208.71 | $56.32 |
| 10% annual growth in share price | $186.16 | $101.79 |
| Original peer EV/sales benchmark | $295.91 | $324.55 |

In the 2015 group the flat price was closer for all 14 issuers. Six cash acquisitions are included. The combined model's median absolute error rose from $138.36 to $151.96, and its stress range covered two outcomes. Its modest $0.53 mean improvement over the original disappears when certain single issuers are removed. In the 2021 group, the combined model improved 20 of 32 central forecasts and the range covered 29 outcomes. Its mean advantage over the original survived removal of any single issuer, ranging from $2.58 to $9.03 per $100.

Comparable retention was available for two earlier issuers and 23 later issuers. Incremental gross profit was available for 13 and 31, respectively. Funding inputs were available for all 46 observations. The earlier group is a subset of Scale's 44 public SaaS companies. Five profitable peers set the earlier terminal margin distribution. Eligibility used the annual weighted-average share proxy, which can understate equity capitalization soon after an IPO. Two names lacked a recent comparable annual filing in the packet and one lacked a verified entry price. The funds and issuer mix differ across samples, so market conditions alone cannot explain the difference in accuracy. [Scale’s May 2015 constituents](https://www.scalevp.com/blog/the-current-state-of-saas)

The adjustment also missed operating outcomes. Among the eight earlier issuers with comparable fifth-year financials, annual revenue growth error rose from 9.66 to 10.02 percentage points and operating margin error from 5.77 to 6.19 points. In the later group these errors rose from 9.06 to 10.71 and from 9.63 to 9.98 points across 20 issuers. Annual share growth errors rose from 2.19 to 3.30 points on the earlier eight and from 2.95 to 3.12 on 19 later issuers.

## Implications for Amber

Keep this version in research. The 2015 profitable peers had a median operating margin of 6.0%, compared with 18.7% in 2021. The model uses that margin as its starting assumption for mature profitability and fades every issuer to 2.5% revenue growth by year ten. Salesforce illustrates the sensitivity to what comes after year five. The combined model projected $16.63B of revenue against $17.10B reported, yet projected $17.05 per share against a $171.33 close. For further development, estimate how long growth can persist and how much gross profit can convert to cash as the business matures. Contemporary peer operating margins and standard sales-to-capital assumptions need independent validation as inputs to that calculation.

For Anthropic, the September 2026 quarter's approximately 900% net revenue retention measures revenue from qualifying customers relative to the same customers a year earlier. It excludes fixed-price Pro, Max and Ultra subscriptions. Consumption accounted for 79% of nine-month revenue. The prospectus puts compute and infrastructure expense at $18.8B for those nine months and includes research and model development alongside customer serving costs. It estimates $70.7B of contractual payments in the following twelve months, including $4.2B subject to conditions or termination rights. Estimate paid usage per cohort, the cost of serving that usage, and the timing and utilization of committed capacity before converting growth to per-share value. The SaaS candidate gives its maximum retention adjustment to any issuer at 130% or above. Its retention formula cannot distinguish Anthropic’s expansion from much smaller increases. [Anthropic’s final prospectus](https://www.sec.gov/Archives/edgar/data/2130357/000162828026074944/anthropicpbc-424b4.htm)

## Replay

Run `python3 scripts/valuation-cloud-cycle.py` from the repository root. The portable formation packet includes filing links, the raw driver inputs, peer margins and issuer exclusions. The separate outcome packet records shareholder consideration for exits, closing prices and available subsequent filing accessions. The generated score includes all eight comparisons per issuer and the effect of omitting one company at a time. The first study’s original forecasts were reproduced exactly.
