# Pooled bank return persistence study, December 30, 2026

**Decision:** keep `bank-equity-v3` and its 35% rate. One of the three gates in the [registration](bank-return-persistence-pooled-registration.json) failed.

## Question

The published rate says 35% of a bank's return advantage is left after five years. It was fitted on formation years 2012 to 2014, and the [original study](bank-return-persistence-study.md) noted it may be low. This study fitted one rate on 2012 to 2019 and checked it on data neither estimate had used.

## Result

The pooled rate is 60%. Errors are in points of return on tangible common equity. Lower is better.

| Check | Observations | 35% rate | 60% rate | Gate |
| --- | ---: | ---: | ---: | --- |
| Large banks, 2020 to fiscal 2025 | 79 | 4.50 | 4.18 | Passed |
| Banks with $2 billion to $10 billion of assets | 764 | 4.535 | 4.554 | Failed |
| Five-year prices | | | | Not scored |

The margin of failure is small, but the smaller banks' own rate is 26%, which is closer to the published rate than to 60%.

## What it suggests

Advantages may last longer at large banks. The least-squares rate was 61% for banks above $10 billion in 2012 to 2019 and 68% in 2020. If so, the published model undervalues strong large banks such as JPMorgan. A rate that depends on size was not registered, and these samples have now been used, so it needs new outcomes. Formation year 2021 can be checked once fiscal 2026 annual reports are filed in early 2027.

About one in five banks had no fifth-year outcome. The [score](bank-return-persistence-pooled-score.json) has the counts. Run [`valuation-bank-return-persistence.py`](../../scripts/valuation-bank-return-persistence.py) with `--pooled` to repeat it.
