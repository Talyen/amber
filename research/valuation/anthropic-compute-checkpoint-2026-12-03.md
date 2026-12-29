# Anthropic forecast checkpoint (December 3, 2026)

Frozen pre-results checkpoint for [anthropic-compute.md](anthropic-compute.md) (base fair value **$106.08** on Dec 3, 2026; **$179.34** on Sept 30, 2031).

- **Scenario packet SHA-256:** `2691547d23bf053bb61079f03a89991a7169b867ee1a97158da773b96ee4226b`
- **Latest SEC filings at checkpoint:** Dec 1 ownership disclosure and Nov 25 [IPO closing 8-K](https://www.sec.gov/Archives/edgar/data/2130357/000162828026075973/ant-20261119.htm) ([SEC submissions](https://data.sec.gov/submissions/CIK0002130357.json), [source prospectus](https://www.sec.gov/Archives/edgar/data/2130357/000162828026074944/anthropicpbc-424b4.htm)). The first actual-vs-forecast check awaits the next operating filing.

## Pre-results operating benchmarks

| Operating measure | Est. Oct to Dec 2026 | Est. FY ending Sept 2027 | Evidence to record |
| --- | ---: | ---: | --- |
| Consumption revenue | $16.29B | $81.91B | Filed consumption revenue and period |
| Subscription revenue | $4.26B | $20.44B | Filed subscription revenue and period |
| Total revenue | $20.55B | $102.34B | Consolidated GAAP revenue |
| Serving compute | $2.79B | $13.07B | Customer-serving expense (if separately disclosed) |
| Cost of revenue proxy | $2.94B | $13.76B | Filed cost of revenue by function |
| Workload demand (serving + other) | $10.66B | $49.89B | Compare alongside total compute and capacity disclosures |
| Modeled compute cash payments | $20.86B | $83.45B | Cash paid or scheduled, where disclosed |
| Share dilution | See bridge below | See bridge below | Cover-date shares by class, GAAP diluted shares, awards, conversions |

## How quarterly estimates are derived

Annual projections end September 30. Quarter benchmarks interpolate those rates while preserving the full-year totals:

- **Revenue & serving compute:** Bridges Sept ($71B) to Oct ($81B) run rates, then linearly interpolates Oct to Sept 2027. Cost-of-revenue proxy divides serving compute by the assumed 95% compute share.
- **Non-serving demand & cash payments:** Non-serving demand interpolates between the Q3-based opening rate and Sept 2027; compute cash allocates the year-1 capacity floor evenly across quarters. Delivery and payment timing can swing individual quarters, and GAAP compute expense differs from both cash paid and modeled workload cost.

## Reconciling shares and scoring the next filing

1. **Preserve the frozen artifacts:** Keep this checkpoint and the original scenario packet intact.
2. **Track the share bridge (12.52B -> 18.35B):** The model forecasts year-5 economic shares, not quarterly GAAP diluted shares. When an existing note converts or award vests, move that claim into issued shares once without double-counting; log newly granted claims separately.
3. **Handle calendar year-end filings cleanly:** For a December year-end report, compute Q4 as full-year minus 9-month figures only when scope and line classifications match; compute weighted-average shares for their own period.
4. **Log actuals and variance:** Record the filing accession, date, comparable actuals, and variances against the table above (leaving undisclosed items unmeasured), then record any updated per-share valuation as a new dated observation.
