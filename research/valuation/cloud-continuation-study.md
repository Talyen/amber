# Five-year valuation of loss-making software companies

## Test specified before reading June 2022 outcomes

Use the June 30, 2017 close for the US members of Scale Venture Partners' published May 2015 SaaS roster. Require a public 10-K with fiscal end within 185 days, positive and comparable annual sales, a verified share price, and at least $1B in equity using weighted-average basic shares. Test issuers with nonpositive operating or net income and use profitable constituents as peers. Keep the roster fixed, including businesses acquired between formation and June 30, 2022. Hold early cash proceeds idle, reconcile stock consideration and splits, and label unresolved outcomes. This is an untouched formation date. Its evaluation window overlaps the development windows, and some companies recur. Score previously untested issuers separately.

Keep the original DCF's first five years, financing rules, 11% discount rate and 2.5% perpetual growth rate. Change only its continuation value. For each roster company with three comparable years of revenue in its formation filing and prior growth of at least 10%, divide the latest growth above 2.5% by the preceding growth above 2.5%. Use the cross-sectional median, bounded to 0.50–0.95, as annual persistence of excess growth after year five. This estimates growth duration using the information available at formation. Revert to 2.5% in year fifteen. For cash conversion, take the median among profitable eligible peers of operating cash flow less ordinary capital spending and stock compensation plus an after-tax allowance for interest on debt, divided by gross profit. Bound the conversion to 0–100%. Apply it to each company's own latest gross margin and move from its modeled year-five unlevered cash margin to that level over five years. Use the peer median gross margin if a company does not separately disclose gross profit. Treat modeled stock compensation as an economic expense. Compare per-original-share errors with the unchanged DCF, flat price, 10% annual price growth, and formation peer EV/sales. Freeze the inputs and predictions before collecting the price outcomes.

## Attribution design

On each previously scored cohort, reconstruct the combined forecast and replace the following inputs individually and together with actuals from the nearest matching fiscal year. Year-five revenue resets the sales base for all subsequent years. Year-five economic cash flow replaces that year's contribution to cash and determines financing at the original issue price. Economic cash flow is operating cash flow less ordinary capital spending, separately capitalized software and stock compensation. Diluted weighted-average shares replace the model's year-five denominator. All other inputs stay fixed. A cash-flow substitution measures one year's cash generation. Its effect cannot measure the persistence of future margins. The remaining gap also includes cash accumulated in earlier years, corporate actions, and the market's valuation at exit. Prices are observable shareholder outcomes and provide an imperfect proxy for intrinsic value.

## Error attribution

The unit throughout is mean absolute fifth-year share-price error per $100 of entry price. Within a column, every row uses the same issuers and the same observed prices. The year labels refer to the forecast dates.

| Fifth-year inputs supplied to the combined DCF | May 2015, 8 firms | March 2021, 20 firms |
|---|---:|---:|
| Original forecast inputs | $436.59 | $41.06 |
| Reported sales only | $438.26 | $42.64 |
| Reported economic cash flow only | $433.67 | $41.03 |
| Reported diluted shares only | $438.03 | $44.63 |
| All three reported inputs | $437.48 | $44.87 |

The eight earlier and twenty later firms had standalone annual financial statements near year five. Six earlier and twelve later observations lacked those statements. Their acquisition or cancellation outcomes remain in the original full-cohort price scores. They cannot be included in a matched substitution of standalone results. Some endpoint filings became available after the market close used to score the stock. All substitutions are retrospective. Capitalized internal software is included when separately presented, and acquired businesses are excluded. The share counts are GAAP annual diluted weighted averages on the entry share basis. In a loss year the accounting measure can exclude economically dilutive awards. The joint diagnostic charges the economic cost of equity compensation while also recognizing actual shares, so the individual substitutions are important when interpreting that column.

Salesforce's modeled fifth-year price was $17.05. Observed sales alone gave $17.53, cash flow alone $21.27 and 850M diluted shares alone $12.52. All three yielded $15.97, against $171.33 at the endpoint. The cash-flow substitution captures only that year's cash. Even a perfect estimate of fifth-year sales left the model assigning very little value to what shareholders owned thereafter. [Salesforce FY2020 filing](https://www.sec.gov/Archives/edgar/data/1108524/000110852420000014/0001108524-20-000014-index.html)

## June 2017 forecast and June 2022 outcomes

Of the 44 names on the dated roster, 28 had a usable domestic annual filing and an independently verified entry close. Twenty met the $1B threshold. Eight profitable peers supplied the margin and cash-conversion evidence and twelve loss-making issuers qualified for valuation. Twenty-four eligible growth comparisons across the broader roster implied annual persistence of 81.8% of excess growth, or a half-life of about 3.5 years. The profitable peers' median economic cash flow, including the assumed after-tax interest addback, was 8.9% of gross profit. Combined with issuer gross margins, that produced mature free-cash-flow margins of 4.3%–7.2% of sales. The peer estimates reflect businesses still investing heavily themselves. All forecasts used June 2017 information.

| Forecast | Mean error | Median error |
|---|---:|---:|
| Original operating DCF | $215.36 | $151.46 |
| Revised continuation value | $188.47 | $129.60 |
| Flat price | $131.97 | $69.72 |
| 10% annual price growth | **$107.76** | **$50.67** |
| Peer enterprise value to revenue | $142.22 | $126.45 |

All twelve prices were resolved. Cornerstone OnDemand and Proofpoint were acquired for cash. No issuer in this forecast was cancelled. The revised model improved all twelve forecasts relative to the original DCF, yet underestimated all twelve endpoints. It beat the 10% benchmark on Benefitfocus alone. Ten issuers had appeared in earlier development samples. On the two issuer-disjoint names, Benefitfocus and New Relic, mean error was $34.34 for the revision and $92.17 for the 10% benchmark. Two names provide little evidence about wider performance. [Cornerstone closing filing](https://www.sec.gov/Archives/edgar/data/1401680/000119312521300082/d241649d8k.htm) · [Proofpoint closing filing](https://www.sec.gov/Archives/edgar/data/1212458/000119312521261338/d219408d8k.htm)

**Product decision.** Keep the revised DCF in research. Replacing fifth-year accounting inputs did little to reconcile earlier forecasts with observed prices. Estimating longer growth and cash conversion at formation improved every forecast on the new date, but still lost to all three simpler benchmarks on mean error. This rules out this particular mapping from profitable peers' current economics to mature cash margins as a sufficient fix. The joint experiment cannot identify whether longer growth or cash conversion supplied the gains. No scenario weights or Anthropic assumptions were changed on the strength of this test.

**Replay.** From the repository root, run `python3 scripts/valuation-cloud-continuation.py` for attribution, `python3 scripts/valuation-cloud-continuation.py freeze` for the formation-only forecast, and `python3 scripts/valuation-cloud-continuation.py score` for the comparison. The frozen forecast had SHA-256 `5ce621e258ce6592330dd0cf6bd65934cc25ec72ba0d9deffc6217a6edc6e362` before the endpoint quote query. The accompanying packets record source filings, capex lines, diluted shares, annual revenue histories, exclusions, acquisition terms, common-share split factors and endpoint price queries. All 12 share factors were 1. The split archive had SHA-256 `fe9c17b28246ec2355fd84aede0960c610263e875022222b817907f0c0c8ed74`. On the independent date, the comparator is the original operating DCF used by Amber research.
