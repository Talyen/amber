# Five-year cloud valuation across market cycles

**Verdict: Keep in research.** Adding customer retention, incremental gross profit, and funding adjustments improved the March 2021 cloud cohort ($54.45 -> $47.09 MAE), but failed completely on the earlier May 2015 to May 2020 cycle ($295.57 vs. $186.16 for 10% growth and $208.71 for flat price), and worsened underlying operating forecast errors in both cohorts.

## Protocol

- **Earlier-cycle cohort:** Full public SaaS roster published by [Scale Venture Partners (May 12, 2015)](https://www.scalevp.com/blog/the-current-state-of-saas), formed at the May 15, 2015 close and scored on May 15, 2020 (ending before the March 2021 test begins).
- **Eligibility & baselines:** Same rules as [loss-making-five-year-protocol.md](loss-making-five-year-protocol.md) (US listed operating companies, annual filing within 185 days, >= $1B equity on weighted-average basic shares, operating or net losses; profitable constituents set peer margins and EV/sales). Cash exits are held at face value. Repeat the candidate on the 2021 cohort as a development check.
- **Publishing bar:** Must beat the unchanged DCF, flat price, and 10% annual growth across both cycles, with leave-one-out sensitivity disclosed.

### Three candidate adjustments (tested individually and combined)

Missing inputs leave that component neutral (retention is never inferred from peers):

- **Customer retention:** Uses the latest disclosed dollar-based net retention on an existing cohort (including churn, contraction, and expansion; uses disclosed floor if > 110%; excludes logo retention, gross renewal, and new-customer sales). Shifts annual revenue growth by half of `(net retention - 110%)`, capped at +/- 10 pts, ramping from 0 in year 1 to full in year 4 and fading to 0 by year 10.
- **Incremental gross profit:** When sales grow >= 5%, compares incremental gross margin with the median gross margin of contemporaneous profitable peers, shifting mature operating margin by 35% of the gap (gap capped at +/- 30 pts; terminal margin remains bounded to 2% to 40%).
- **Funding:** Compares recent cash margin (after ordinary CapEx and SBC, excluding acquisitions) with the model's starting unlevered cash margin. Adds the gap (capped at +/- 25% of revenue) at full strength in year 1, fading to 0 by year 5. Loss-year tax benefits are treated as zero.

## Results

Equal-weighted mean absolute fifth-year price error per $100 of starting share price:

| Forecast | May 2015 to May 2020 (14 issuers) | March 2021 to March 2026 (32 issuers) |
| --- | ---: | ---: |
| Original operating DCF | $296.10 | $54.45 |
| + Customer retention only | $296.09 | $53.23 |
| + Incremental gross profit only | $297.08 | $48.02 |
| + Funding only | $293.77 | $55.16 |
| **All three inputs** | **$295.57** | **$47.09** |
| Flat share price | $208.71 | $56.32 |
| 10% annual price growth | $186.16 | $101.79 |
| Original peer EV/sales | $295.91 | $324.55 |

### What broke and why

- **2015 cohort (14 of Scale's 44 SaaS names; 6 cash acquisitions, 5 profitable peers):** Flat price beat the model on all 14 issuers. Median error rose from $138.36 to $151.96, the stress range covered only 2 outcomes, and the tiny $0.53 mean gain vanished when dropping single issuers.
- **2021 cohort (32 issuers):** Improved 20 of 32 central forecasts (range covered 29 of 32), with a leave-one-out advantage of $2.58 to $9.03 per $100 over the original DCF.
- **Coverage gaps:** Retention was available for only 2 of 14 earlier issuers (23 of 32 later); incremental gross profit for 13 and 31; funding for all 46. Weighted-average basic share proxies can understate post-IPO market cap, and issuer mix differed across samples.
- **Worse operating accuracy:** Across issuers with comparable year-5 filings (8 earlier, 20 later), the combined model increased errors across the board:
  - Revenue CAGR error: `9.66 -> 10.02 pts` (2015) and `9.06 -> 10.71 pts` (2021)
  - Operating margin error: `5.77 -> 6.19 pts` (2015) and `9.63 -> 9.98 pts` (2021)
  - Share-count CAGR error: `2.19 -> 3.30 pts` (2015, 8 firms) and `2.95 -> 3.12 pts` (2021, 19 firms)

## Implications for Amber

- **Terminal value dominates:** In 2015, profitable SaaS peers had a median operating margin of just 6.0% (vs. 18.7% in 2021), and the model fades every issuer to 2.5% growth by year 10. At Salesforce, the combined model nailed year-5 revenue ($16.63B projected vs. $17.10B reported) yet estimated $17.05/share against a $171.33 close. Next step: model growth duration and mature cash conversion directly (tested in [cloud-continuation-study.md](cloud-continuation-study.md)).
- **Anthropic note:** In the September 2026 quarter, [Anthropic's final prospectus](https://www.sec.gov/Archives/edgar/data/2130357/000162828026074944/anthropicpbc-424b4.htm) reported ~900% net revenue retention on qualifying customers (excluding fixed-price Pro/Max/Ultra subscriptions; consumption was 79% of 9-month revenue), $18.8B in 9-month compute/infrastructure expense (mixing R&D with serving costs), and $70.7B in next-12-month contractual commitments ($4.2B conditional/terminable). Because the SaaS retention cap saturates at 130%, this formula cannot distinguish Anthropic's expansion from much smaller increases; Anthropic requires explicit cohort usage, serving-cost, and capacity-utilization modeling.

## Replay

Run from the repository root:

```sh
python3 scripts/valuation-cloud-cycle.py
```

The portable formation and outcome packets store filing links, raw driver inputs, peer margins, exclusions, exit consideration, closing prices, and leave-one-out scores (reproducing the earlier study's forecasts exactly).
