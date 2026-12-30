# Amber company valuation research

Research closed on December 3, 2026 using the historical evidence available at closeout. Amber shipped the five-year operating earnings and growth blend to production because it beat fixed-growth baselines on modern development price error. Stock-picking evidence was mixed, and independent prospective outperformance remains unverified. Individual rule changes have been tested one at a time since then, and the [study index](../research/valuation/README.md) lists each result.

For how the live model works, how snapshots publish, and how to roll them back, see [Amber's standard valuation](OPERATING_VALUATION.md).

## Scope and objective

- **Target universe:** Large, profitable operating companies, focusing on the most widely followed businesses. Banks, holding companies, and other specialized structures sit outside this research group.
- **Primary goal:** Estimate five-year fair value per share and flag companies trading at least 20% below snapshot-date fair value when evidence supports it.
- **Evaluation rules:** Price accuracy and individual stock calls are scored separately. Portfolio results are secondary, and one-year outcomes carry zero model-selection weight.
- **Horizons:** Five years is the production horizon. Three years remains an alternative for future work, and seven years is exploratory.

## Development evidence

All price errors below are capitalization-weighted mean absolute errors per $100 of starting price unless noted otherwise.

| Test | Sample | Model | Baselines | Takeaway |
| --- | --- | ---: | ---: | --- |
| 5-year modern (primary) | 80 matched obs. (8 overlapping windows) | 64.58 | 73.50 (10%) / 78.92 (8%) | Lower error than both fixed-growth controls; equal-weighting issuers narrows the 10% edge from 8.91 to 4.96 points. |
| 5-year top 5 per date | 38 of 40 available obs. | 65.19 | 77.57 (10%) | Candidate led on 6 of 8 formation dates. |
| 5-year stock discovery | 16 same-size large-company picks | 5 major winners | 6 (growth alts) / 6 (cap control) | Mixed results; lower price error did not guarantee better individual picks. |
| 1996 to 2001 replay | Historical cycle check | Trailing | Fixed 10% led | Older market regime favored fixed 10%. |
| 3-year modern | Overlapping development windows | 50.91 | 54.86 (10%) | Removing NVIDIA shrank the edge to 0.82 points; fixed 8% led three small older checks. |

**Limits and other candidates:** Overlapping windows and repeated issuers reduce the effective sample size, so these development results do not prove prospective superiority. Growth scenarios and incremental-margin approaches qualified for independent review; wider parameter sweeps and adaptive style selection showed no durable improvement.

## Published December 2026 calls

- **December 1, 2026 release:** Valued 57 companies, including 40 with formation market caps of at least $100 billion ([published snapshot](../src/data/generated/operating-valuation.json)).
- **Entry-ceiling crossings (Dec 1):** 11 of those 40 traded at least 20% below snapshot-date fair value. Ten also had positive historical revenue CAGR in Amber's December 2 index (`NVDA`, `AVGO`, `MU`, `AMAT`, `LRCX`, `NFLX`, `ANET`, `APH`, `APP`, `STX`), while `REGN` had negative revenue CAGR. `NVDA` and `AMAT` used provisional earnings.
- **Next-close check (Dec 2):** Holding the December 1 estimates fixed, `ADI` and `TXN` also crossed below their entry ceilings (13 of 40 total, 11 with positive revenue CAGR). The registered December 1 calls stay frozen until realized outcomes can be scored.

## Economic rationale

Academic studies motivated the model hypotheses, though portfolio-level papers do not establish single-company accuracy.

| Hypothesis | How Amber applies it | Primary research |
| --- | --- | --- |
| Price and sustainable earnings matter | Compare price with normalized or forward earnings, accounting for growth and financing. | [Lakonishok, Shleifer and Vishny](https://doi.org/10.1111/j.1540-6261.1994.tb04772.x), [Frankel and Lee](https://doi.org/10.1016/S0165-4101(98)00026-3) |
| Profitability and reinvestment carry signal | Test gross profit, cash profitability, and returns on new investment. | [Novy-Marx](https://doi.org/10.1016/j.jfineco.2013.01.003), [Ball et al.](https://doi.org/10.1016/j.jfineco.2016.03.002) |
| Growth and margins revert | Challenge long-run projections and reconcile earnings, cash, investment, and share count. | [Chan, Karceski and Lakonishok](https://www.nber.org/papers/w8282), [Fama and French](https://doi.org/10.1086/209638) |
| Repeated selection overstates edge | Pre-register candidates, track trials, account for overlap, and keep independent outcomes. | [Harvey, Liu and Zhu](https://www.nber.org/papers/w20592), [McLean and Pontiff](https://doi.org/10.1111/jofi.12365) |

Selection and sensitivity rules live in the [largest-company registration](../research/valuation/fair-value-largest-company-registration.json), with its detailed score pinned in the [receipt](../research/valuation/fair-value-largest-company-receipt.json).

## Archive status

Scheduled prospective cohort capture and research workflows closed on December 22, 2026 so Amber can focus on product, coverage, and user growth. The last local collection jobs stopped on December 30, 2026, and the scripts that ran only for them were removed. Historical registrations, study write-ups, and the portable private research package remain archived:

- [Study index and archived prospective protocol](../research/valuation/README.md)
- [Recover and replay the frozen research package](VALUATION_RESEARCH_RECOVERY.md)
