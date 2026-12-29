# Anthropic common-share valuation (December 3, 2026)

**Research estimate (not published in production):** Base fair value is **$106.08 per share on December 3, 2026** and **$179.34 on September 30, 2031**. Against the December 3 close of **$121.04** ([price series](https://query1.finance.yahoo.com/v8/finance/chart/ANT?period1=1796083200&period2=1796342400&interval=1d)), the base target implies **8.5% annual appreciation** over 4.82 years (zero dividends), compared with $191.70 on a 10% annual benchmark.

| Scenario | Dec 3 value | Sept 2031 value | Year-5 revenue | Year-5 FCF | External funding (Y1 to Y5) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Stress | $0 | $0 | $109B | -$40B | $52B required |
| **Base** | **$106.08** | **$179.34** | **$432B** | **$108B** | **$0** |
| Upside | $380.42 | $615.80 | $754B | $259B | $0 |

Scenarios have no assigned probabilities. In stress, opening cash runs out in FY2030; even if investors supply the $52B needed through year 5, modeled cash flows leave zero residual for common shares (contract renegotiation, a sale, or an early wind-down could produce a different recovery).

## What moves the estimate

One-at-a-time base sensitivities (operating growth shocks apply to year-1 and year-5 anchors and fade to zero by year 10):

| Assumption | Shock | Lower value | Higher value |
| --- | ---: | ---: | ---: |
| Annual paid volume growth | +/- 10 pts | $52.50 | $185.33 |
| Annual realized price change per unit | +/- 5 pts | $56.95 | $172.87 |
| Non-serving compute spend growth | +/- 10 pts | $128.69 | $69.65 |
| Discount rate | +/- 1.5 pts | $135.65 | $85.52 |
| Subscription revenue growth | +/- 10 pts | $96.80 | $120.58 |
| Serving-cost reduction per unit | +/- 5 pts | $98.77 | $111.31 |
| Usable share of delivered capacity | +/- 10 pts | $104.99 | $106.97 |

- **What $121.04 prices in:** Holding other base assumptions fixed, the Dec 3 close requires paid-volume growth ~2.2 pts above base at both early anchors ($455B year-5 revenue vs. $432B base). The $83 IPO price requires ~$395B under the same test. Higher realized pricing or lower sustained R&D compute can also bridge the gap.
- **Terminal value dominates:** By September 2031, base equity value consists of $399B in cash (including option proceeds) plus $2.89T in discounted post-2031 cash flows (**88% of equity value**), reaching $884B revenue and a 31% FCF margin by 2036. Stalling after 2031 would cut fair value sharply.

## Model inputs and operating trajectory

Baseline from [Anthropic's final prospectus](https://www.sec.gov/Archives/edgar/data/2130357/000162828026074944/anthropicpbc-424b4.htm) (9 months ended Sept 2026):

- **Revenue mix:** $33.242B total ($26.306B consumption, $6.936B subscriptions); $4.812B cost of revenue (largely serving compute), giving an 85.5% gross margin (90.2% incremental gross margin YoY). Total compute/infrastructure expense was $18.808B (Note 15 puts research compute in R&D and free usage in S&M).
- **Starting run rates:** Opens at the reported $71B September exit run rate and bridges to the $81B October observation in month 1, using the 9-month mix and an indexed starting volume of 100 (a constant workload basket, since aggregate paid units and unit prices are undisclosed).

### Scenario assumptions (year 1 -> year 5)

| Annual assumption | Stress | Base | Upside |
| --- | ---: | ---: | ---: |
| Existing-customer net paid volume growth | 18% -> -4% | 65% -> 18% | 85% -> 24% |
| New-customer added volume (% of opening) | 18% -> 12% | 27% -> 13% | 34% -> 16% |
| Realized price change per paid unit | -18% -> -10% | -12% -> -5.5% | -9% -> -4% |
| Subscription revenue growth | 20% -> 4% | 52% -> 16% | 70% -> 22% |
| Serving-cost reduction per unit | 12% -> 7% | 22% -> 12% | 27% -> 15% |
| Non-serving compute spend growth | 30% -> 10% | 48% -> 18% | 58% -> 22% |
| Usable share of contracted capacity | 65% | 85% | 95% |
| Discount rate / perpetual growth | 13.5% / 2% | 11.5% / 2.5% | 10.5% / 3% |

- **Retention note:** The prospectus's ~900% September net revenue retention covered a fast-growing subset excluding fixed-price plans. Base models 145% year-1 dollar retention (`1.65 * 0.88`) before new customers; new and existing units share the same economics, and early rates fade toward year-10 anchors.
- **Compute & commitments:** Opening serving spend is 95% of cost of revenue; opening non-serving compute is annualized Q3 total compute minus serving spend (noting Q3 included $5B of expensive short-term compute). Each year pays the delivered commitment bill plus incremental purchases when workloads exceed usable capacity (GPU hours and scheduling are unobserved). The $900.9B in compute obligations ($70.7B in Y1, $451.6B through Dec 2030, $449.3B spread through Dec 2045; up to $186.2B conditional/terminable) plus $162.5B base variable commitments (midpoint of $150B to $175B) are modeled on the full delivery schedule.
- **Other costs & taxes:** Strips compute, $3.3B SBC, and $2.1B donation matching from opening opex; treats 18% of sales as variable cost (including partner economics) and grows fixed opex separately. Charges 4% of sales for cash-equivalent SBC, 2% for other CapEx, 3% of positive incremental sales for working capital, and 24% cash tax on positive operating profit (no loss offsets, cash interest, dividends, or buybacks).

### Base five-year projection (fiscal years ending September 30)

| Year | Revenue | Serving compute | Other compute | Total compute cash | FCF | Closing cash (pre-options) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 2027 | $102B | $13B | $37B | $83B | -$17B | $227B |
| 2028 | $164B | $18B | $53B | $138B | -$29B | $199B |
| 2029 | $245B | $25B | $72B | $138B | $20B | $219B |
| 2030 | $339B | $31B | $93B | $144B | $67B | $286B |
| 2031 | $432B | $37B | $112B | $158B | $108B | $393B |

## Cash, economic share bridge, and valuation mechanics

- **Opening cash:** $244.6B pro forma cash and short-term investments after the November IPO and exercised overallotment ([IPO closing 8-K](https://www.sec.gov/Archives/edgar/data/2130357/000162828026075973/ant-20261119.htm)). Annual modeling can miss intra-year liquidity troughs or delivery timing.
- **Year-5 economic share count (18.35B base):**

| Component | Shares (B) | Notes |
| --- | ---: | --- |
| Post-IPO common equivalents | 12.520 | Starting economic common count |
| Remaining Amazon notes | 1.548 | Assumed full conversion (subject to ownership cap; no second cash claim) |
| RSUs & options | 2.848 | 1.074B RSUs (holder-funded taxes) + 1.774B options (+$5.16B exercise proceeds) |
| Charitable matching & benefit fund | 1.400 | 0.553B vested matching + 0.847B assumed public benefit fund distributions |
| Other post-September issuances | 0.029 | Disclosed post-period issuances |
| **Total economic shares** | **18.35** | Future discretionary grants or price-triggered benefit-fund shares could dilute further |

- **Valuation formula:** Sept 2031 share price = `(cash + PV of cash flows from Oct 2031 through Sept 2046 + capitalized terminal value) / economic shares`, floored at $0. Required external funding issues shares at $41.50 / $83.00 / $124.50 (stress / base / upside), assuming market access. Dec 3 fair value discounts Sept 2031 over 4.82 years.

## Replay

```sh
python3 scripts/valuation-anthropic-compute.py
python3 -m unittest discover -s tests -p test_valuation_anthropic_compute.py
```

The adjacent JSON stores full annual projections, price hurdles, and sensitivities. See [anthropic-compute-checkpoint-2026-12-03.md](anthropic-compute-checkpoint-2026-12-03.md) for the frozen pre-results checkpoint.
