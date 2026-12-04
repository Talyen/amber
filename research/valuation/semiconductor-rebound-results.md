# Semiconductor rebound test, December 3, 2026

Keep the existing model. Pulling an unusually strong sales recovery or margin halfway back toward the issuer's own recent history raised average forecast error at every measured horizon. The 10% annual price-growth benchmark had the lowest average error in each comparison.

| Sample and horizon | Existing operating model | Rebound adjustment | 10% benchmark |
|---|---:|---:|---:|
| Development, 3 years | $63.22 | $63.51 | $61.64 |
| Development, 5 years | $136.11 | $137.85 | $118.96 |
| Reserved, 3 years | $47.57 | $47.89 | $45.03 |
| Reserved, 5 years | $59.11 | $64.56 | $49.80 |
| Reserved, 7 years | $164.68 | $170.09 | $152.04 |

Values are mean absolute errors in terminal share price per $100 of entry price. Lower is better. The two development dates receive equal weight. Within each date, each company receives equal weight. The September 2014 cohort contributed five issuers, June 2020 contributed eight, and March 2021 contributed eleven. All 53 mature issuer-date-horizon outcomes were matched. The two newer cohorts reach seven years in 2027 and 2028. The earlier cohort was reserved specifically for this rule. This is a retrospective test using annual financials and archived fund holdings.

The adjustment changed three of the five reserved companies. At five years it improved Micron and worsened Analog Devices and Xilinx. Micron's forecast fell from $48.60 to $47.78 against a $42.85 close. The same rule in March 2021 lowered Micron's five-year forecast from $113.59 to $111.40 against a $337.84 close. At seven years the revision worsened all three changed forecasts. Removing the company that most favored the adjustment did not reverse the ranking at any reserved horizon.

Historical evidence covered 75, 139 and 152 eligible cross-industry peers in the 2014, 2020 and 2021 cohorts respectively. The reserved cohort consisted of Analog Devices, Applied Materials, Intel, Micron and Xilinx. The latest comparable annual reports can predate an available interim report. This panel offers limited evidence about today's Nvidia, SanDisk or TSMC. The comparison supports rejecting this specific adjustment.

Forecast inputs and the reserved cohort were fixed before scoring. Terminal prices use the last trading close on or before each anniversary and the value of one original share, including successor shares. The portable outcomes record the exact market query and source hashes. [Protocol](semiconductor-rebound-protocol.md) · [Formation forecasts](semiconductor-rebound-formation.json) · [Terminal prices and share actions](semiconductor-rebound-outcomes.json) · [Company-level errors](semiconductor-rebound-score.json)

To replay from the repository root, run `python3 scripts/valuation-semiconductor-score.py /tmp/rebound-score.json` with a new output file. The point-in-time forecast builder takes the archive root and a new output path. [Forecast builder](../../scripts/valuation-semiconductor-rebound.ts)
