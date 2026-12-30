# Noncontrolling interest study, December 30, 2026

**Decision:** adopt. Operating income now excludes the part that belongs to outside owners of subsidiaries. The [registered test](fair-value-noncontrolling-registration.json) passed, with a small improvement.

## Question

A share of Carvana, TKO or Tenet buys only the parent's part of the business. The model compared the parent's market value with all consolidated operating income, so these companies looked cheaper than they are. Growth also moved when the outside share changed.

## Rule

The outside share is ProfitLoss less NetIncomeLoss, divided by the larger of ProfitLoss and operating income. Operating income in each comparable period is reduced by that share before margins, multiples, per-share growth and peer statistics are calculated. Losses borne by outside owners change nothing. A company without the figures for both periods keeps its reported operating income. No parameter was fitted.

## Result

Errors are per $100 of starting price. Lower is better.

| Sample | Previous model | Parent's income |
| --- | ---: | ---: |
| 29 cases with an outside share of at least 1% | $68.45 | $67.90 |
| 5 of those with a share of at least 5% | $41.27 | $39.06 |
| Full roster, capitalization weight | $74.88 | $74.78 |

The change was closer in 16 of 29 cases, which cover 11 issuers. The 5% group was not registered.

**How to read it:** the archived companies are worth at least $100 billion, and few have large outside owners. The test shows the rule does no harm at that size. It does not measure the benefit for companies like Carvana. The accounting is the main reason to adopt. Outcomes had also been opened by earlier studies, windows overlap and issuers repeat.

## Share counts that already include outside owners

Some diluted counts assume outside owners swap their units for listed shares. Removing their profit as well would count them twice. When a diluted count is more than 1.25 times basic shares and outside owners have a share of profit:

- If one period is affected, that period uses basic shares.
- If both are affected, operating income and shares stay as filed.

This check was added after scoring, from TKO's filing, where the prior-year diluted count was 199 million against 82 million basic shares, and the current counts nearly match. It affects only TKO today and was not part of the historical test.

## Effect on December 29, 2026 estimates

Of 432 valued companies, 66 have an outside share of at least 1%. Fair value moves by more than 1% for 28 and more than 5% for six. The 20% discount shortlist does not change.

| Company | Outside share | Previous fair value | Revised | Close |
| --- | ---: | ---: | ---: | ---: |
| Carvana | 27% | $84.79 | $69.55 | $79.76 |
| TKO | 47% | $309.23 | $276.92 | $222.17 |
| Live Nation | 13% | $168.00 | $150.73 | $194.38 |
| Uber | 4% | $64.52 | $60.92 | $58.86 |
| MasTec | 6% | $180.67 | $170.86 | $188.91 |
| Crown Holdings | 8% | $143.21 | $135.97 | $122.27 |
| DaVita | 9% | $209.05 | $216.93 | $162.81 |

DaVita rises because outside owners took a smaller share than a year earlier, so the parent's profit grew faster than the total.

Estimates built from foreign filings or an earnings release still use consolidated operating income. The calculation is in [`valuation-noncontrolling-interest.py`](../../scripts/valuation-noncontrolling-interest.py), and the [score](fair-value-noncontrolling-score.json) lists every changed case.
