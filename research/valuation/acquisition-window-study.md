# Acquisition window study, December 30, 2026

**Decision:** adopt. Amber now also finds a material acquisition that closed partway through the prior period. This completes the [pro forma growth rule](pro-forma-growth-study.md). It is not evidence of better forecasts, because the archive holds too few cases to test it.

## Problem

The published rule looked for deals only between the two period ends. When a deal closed inside the prior period, that period held only part of the acquired sales, so reported growth still counted purchased sales. Companies valued on annual filings are most exposed, because their prior period is a full year.

## Rule

When the published test finds nothing, Amber compares goodwill at the end of the prior period with goodwill on the day before it began. An increase of at least 20% of total assets on that opening day flags the company. The threshold, the pro forma measurement and its use in the forecast did not change. The [registration](fair-value-acquisition-window-registration.json) was committed before any pro forma growth or revised value was calculated.

## Historical check

The five archived cohorts contain five such cases: Adobe in January 2020, and Salesforce, Linde, CVS Health and United Technologies in March 2020. The registration needed eight priced cases to score a test, so none was scored and no accuracy gain is claimed.

## Effect on December 29, 2026 estimates

A full local run of the nightly pipeline screened the same 751 companies as the published snapshot. Two of the 432 companies with estimates were newly flagged. No other company's inputs changed beyond floating-point rounding.

| Company | Reported growth | Pro forma growth | Previous fair value | Revised | Price |
| --- | ---: | ---: | ---: | ---: | ---: |
| Synopsys | 39% | 10% | $276.25 | $289.28 | $419.66 |
| e.l.f. Beauty | 51% | 30% | $118.02 | $108.88 | $99.47 |

Synopsys rises even though its growth falls. It paid for Ansys partly with shares, and the published rule stops counting shares issued for a deal as dilution. That offsets more than the lost growth.

## Limits

Goodwill can also rise from measurement adjustments or currency. Deals below the threshold and untagged deals stay undetected.
