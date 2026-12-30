# Dividend return study, December 29, 2026

**Decision:** keep the published forecast. Counting dividends inside the 10% annual return improved the average dividend payer but raised capitalization-weighted error on the full roster, so the [registered test](fair-value-dividend-return-registration.json) failed.

## Question

The operating model lets every share price grow 10% a year before its adjustments. A company that also pays a 4% dividend is then assumed to return 14%. The study asked whether subtracting the dividend yield from price growth improves the target.

## Rule

Recurring dividends are the lower of the last two trailing years of cash paid, divided by market capitalization. The published target is multiplied by ((1.10 - yield) / 1.10) ^ years. No parameter was fitted.

## Result

Errors are per $100 of starting price. Lower is better.

| Sample | Published model | Dividends counted |
| --- | ---: | ---: |
| 130 dividend-paying cases, equal weight | $73.16 | $72.17 |
| 129 cases without NVIDIA | $66.39 | $65.40 |
| 38 dividend-paying issuers, one weight each | $78.30 | $75.79 |
| Full roster, capitalization weight | $74.88 | $75.54 |

The change was closer in 68 of 130 cases. It helped most at yields of 2% to 3% ($43.04 to $35.30) and hurt above 3% ($44.71 to $52.88).

**How to read the failure:** the published model already underestimated these years by $39.99 on average, and this change can only lower a target. With each date's average miss removed, roster error fell from $71.19 to $69.98. That comparison was registered as a diagnostic and does not change the decision. The accounting argument still holds, so the test is worth repeating on formations with weaker markets.

The replay matched all 542 archived component forecasts first. Outcomes had been opened by earlier studies, windows overlap and issuers repeat. The [score](fair-value-dividend-return-score.json) lists every changed case. The rejected calculation is not in the production code.
