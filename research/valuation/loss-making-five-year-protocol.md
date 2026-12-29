# Five-year loss-making operating-company development test

**Verdict: Keep in research.** The operating DCF beat the 10% and peer EV/sales benchmarks on the March 2021 cloud cohort, but lost badly to both 10% growth and flat price on the broader loss-making panel and only narrowly edged out flat price on cloud ($54.45 vs. $56.32).

## Protocol

- **Decision bar:** Score the broad and cloud panels separately using equal-weighted mean absolute error (MAE) per $100 of starting share price (averaged within each issuer first). Publishing requires beating both 10% annual price growth and contemporaneous profitable-peer EV/sales, useful scenario-range coverage, and confirmation in a second time period.
- **Sample selection:** Dated US index holdings (Sep 2014, Jun 2020, Sep 2020, Mar 2021) plus Sep 2020 WCLD holdings for the March 2021 cloud panel. Eligibility: >= $1B equity, positive comparable revenue, nonpositive operating or net income, excluding financials and REITs. No terminal data is used in selection or forecasting.
  - *Cloud panel:* Recent annual filings, weighted-average basic shares as equity-cap proxy, profitable roster members as peers.
  - *Broad panel:* Filing-dated quarterly or annual inputs, reported shares outstanding, profitable peers in the narrowest matching SIC prefix (>= 5 observations).
- **Outcomes:** Split-adjusted end prices and verified shareholder consideration (cash proceeds held idle, ordinary dividends excluded, unresolved security changes kept explicit). Standalone year-five filings (within 100 days of the anniversary) also track revenue CAGR, operating margin, and share-count CAGR errors.

### Fixed model assumptions (downside / base / upside)

Downside and upside outputs are stress scenarios with no assigned probabilities.

| Lever | Setting |
| --- | --- |
| Initial sales growth | Historical growth (bounded to -30% to 80%), with -10 / 0 / +10 pt offsets; fades to 2.5% by year 10 |
| Mature operating margin | Moves to peer 25th / 50th / 75th percentile (bounded to 2% to 40%) over 9 / 7 / 5 years; SBC stays in opex |
| Growth reinvestment | $1.25 / $2.00 / $3.00 of incremental sales per $1 invested |
| Financing (years 1 to 5) | Retain cash, 5% debt interest, 25% tax on positive pretax income; fund deficits with new shares at 50% / 75% / 90% of the 10% path (downside wipes out equity if external funding > 50% of initial market cap) |
| Terminal valuation (after year 5) | Discount 5 more years of unlevered cash flow plus stable terminal value at 13% / 11% / 9%, add year-5 net cash, divide by ending shares |

## Results

Five-year MAE per $100 of starting share price (equal weight per issuer). Flat price was added as a post-hoc diagnostic.

| Cohort | Resolved obs. | Model | 10% growth | Peer EV/sales | Flat price |
| --- | ---: | ---: | ---: | ---: | ---: |
| Broad operating companies | 110 of 135 (82 issuers) | $102.57 | $83.23 | $172.00 | $73.25 |
| March 2021 cloud companies | 32 of 32 | $54.45 | $101.79 | $324.55 | $56.32 |
| Cloud growing >= 20% | 25 of 25 | $55.18 | $109.06 | $317.41 | $62.76 |

### Key findings and caveats

- **Cloud panel (32 issuers, including 11 acquisitions and 1 equity cancellation):** The central forecast underestimated 22 of 32 outcomes. The scenario range covered 28 of 32 (with a $0 lower bound in 25 cases). Across 20 issuers with standalone year-5 filings, errors averaged 9.1 pts in revenue CAGR, 9.6 pts in operating margin, and 3.0 pts in share-count CAGR (19 issuers).
- **Broad panel:** 25 prices remained unresolved due to incomplete security changes/distributions, and only 53 observations had comparable share counts. On the 3 issuers with >= 50% cumulative dilution, model MAE was $89.15 vs. $48.69 for the 10% path.
- **Illustrative cases:**
  - *Cloudflare:* Projected $2.27B sales (actual $2.17B) and +6.3% margin (actual -9.6%), yielding a $14.60 central ($48.69 upside) estimate vs. a $206.34 close, showing how hard growth fades and margin caps can diverge from market multiples.
  - *2U:* Central estimate was $52.97; the downside hit $0, matching the actual common-equity wipeout.
- **Next research direction:** Test another market cycle (see [cloud-cycle-protocol.md](cloud-cycle-protocol.md)) using retention, incremental gross profit, and serving costs. For usage-priced AI companies, model usage vs. contracted recurring revenue, compute commitments, and financing waterfalls explicitly (this listed common-stock panel does not validate private or preferred share classes).

## Replay

Run from the repository root (uses only the Python standard library and the portable packets):

```sh
python3 scripts/valuation-loss-making.py score
```

With the original local research archives available, rebuild formations and evidence via:

```sh
python3 scripts/valuation-loss-making.py freeze
python3 scripts/valuation-loss-making-evidence.py
```

Public source links: [SEC historical cloud holdings](https://www.sec.gov/Archives/edgar/data/1350487/000175272420248324/primary_doc.xml), [SEC financial statement data](https://www.sec.gov/data-research/sec-markets-data/financial-statement-data-sets), [historical market archive](https://www.dolthub.com/repositories/post-no-preference/stocks).
