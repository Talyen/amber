# Acquired growth study, December 29, 2026

**Decision:** keep the published forecast. Removing above-peer growth credit after a material acquisition increased five-cohort price error, so the [registered test](fair-value-acquired-growth-registration.json) failed. Amber discloses the acquisition beside the estimate instead. A later [pro forma growth study](pro-forma-growth-study.md) changed the forecast where filings disclose growth without the deal.

## Question

The operating model extrapolates year-over-year growth. After a large acquisition, that growth includes purchased sales. Allison Transmission's December 28, 2026 fair value was 2.29 times its price after sales roughly doubled through a $2.5B cash purchase. The study asked whether capping such growth at the peer center improves the forecast.

## Rule

A comparison is flagged when trailing twelve-month cash paid for businesses, or the increase in goodwill, reaches 20% of total assets at the prior-year period end. The 20% level follows the SEC's significance test for acquired businesses. It was fixed before scoring, and no other setting was tried.

## Result

Errors are per $100 of starting price.

| Sample | Published model | Acquired growth capped |
| --- | ---: | ---: |
| 18 changed cases, equal weight | $97.25 | $104.13 |
| 17 changed cases without NVIDIA | $54.57 | $58.61 |
| Full roster, capitalization weight | $74.88 | $75.38 |

The revised rule was closer in 8 of 18 cases. It helped most at Fiserv after First Data. It hurt most at NVIDIA after Mellanox and at AMD after Xilinx, where strong organic growth followed the deal.

The replay used the production calculator on January 2020, March 2020 and June 2021 at five years, and December 2021 and June 2022 at three years. It matched all 542 archived component forecasts before the rule was applied. Outcomes had been opened by earlier studies, the windows overlap, and several issuers repeat. The [score](fair-value-acquired-growth-score.json) lists every flagged case, including those without an observed price.

The flag itself comes from [`valuation-acquired-growth.py`](../../scripts/valuation-acquired-growth.py). The rejected calculation is described in the registration and is not in the production code.
