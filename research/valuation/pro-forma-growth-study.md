# Pro forma growth study, December 29, 2026

**Decision:** adopt. When a filing discloses pro forma revenue for a material acquisition, the operating forecast uses that growth instead of reported growth. The [registered test](fair-value-pro-forma-growth-registration.json) passed narrowly, and the pass depends on Fiserv.

## Question

The [earlier study](acquired-growth-study.md) capped growth after every large deal and raised historical error. It treated a company that only bought sales the same as one that was also growing quickly. Pro forma revenue shows both periods as if the acquired business had been owned throughout, so it can tell them apart.

## Rule

For companies already flagged with a material acquisition, purchased growth is reported log revenue growth less pro forma growth. It is removed from the revenue signal. New shares offset it first, because the share count already charges the company for sales it bought with stock. The rest is removed from growth in operating earnings per share. Peer centers, margins, multiples, the blend and its cap stay fixed. Without a usable disclosure, the forecast does not change.

## Result

Errors are per $100 of starting price. Lower is better.

| Sample | Previous model | Pro forma growth |
| --- | ---: | ---: |
| 12 changed cases, equal weight | $122.17 | $120.20 |
| 11 changed cases without NVIDIA | $58.48 | $55.48 |
| Full roster, capitalization weight | $74.877 | $74.869 |

Six of the 12 cases moved closer. Pro forma growth was measurable for 16 of 23 flagged cases, and 13 of those had an observed price. Intuit in June 2022 did not change because its prior-year quarter already included the acquired business.

**What the result does not show:** the improvement comes from Fiserv after First Data. Without it, average error on the other 11 cases rises from $124.08 to $125.99. The test supports "no worse", not "more accurate". The reason to adopt the rule is that a forecast should not extrapolate sales a company bought. The outcomes had also been opened by earlier studies, windows overlap and issuers repeat.

After scoring, three more quarters were derived from pairs of disclosures that the registered rule does not combine. The direction was the same, and they are reported in the [score](fair-value-pro-forma-growth-score.json) only.

## Effect on December 28, 2026 estimates

Of 421 companies with domestic periodic filings, 28 were flagged and 15 had measurable pro forma growth. The other 416 of 431 published estimates did not change.

| Company | Pro forma growth | Previous fair value / price | Revised |
| --- | ---: | ---: | ---: |
| Allison Transmission | 16% | 2.29 | 0.89 |
| Keurig Dr Pepper | 6% | 1.68 | 0.87 |
| Amphenol | 40% | 1.65 | 1.27 |
| Neurocrine | 30% | 1.29 | 1.19 |
| Global Payments | -1% | 1.10 | 0.85 |

Neurocrine leaves the 20% discount shortlist and Amphenol stays on it. The remaining 13 flagged companies, including Omnicom and Palo Alto Networks, keep the disclosure that their forecast counts purchased sales.

[`valuation-pro-forma-growth.py`](../../scripts/valuation-pro-forma-growth.py) captures the filings and measures growth each night.
