# Research UI review

This reviews the changes in [#58](https://github.com/Talyen/amber/pull/58) against three questions. How does the price compare with Amber’s estimate? How has the business changed? Which assumptions could change the conclusion?

| Change in #58 | Decision | Reason |
| --- | --- | --- |
| Explore headline, share preview and production headline check | Revert the positioning and adjust the supporting text and check | “Understand any public company in 60 seconds.” gives readers a clear task. Search shows the coverage count. Coverage and valuation availability vary. |
| Compact featured-company strip | Replace | A dated close, fair value, gap and small charts give readers a useful first comparison. Phones can swipe across companies. |
| Explore columns and phone sort | Adjust | Lead with growth, cash generation, returns and valuation. Keep the selected sort value visible on phones. Retain specialized filters, saved sort links and optional implied growth. |
| List filter, watchlist controls, muted text and navigation | Keep | A distinct list filter, larger touch targets, stronger contrast and compact navigation make the small screen easier to use. |
| Command search | Adjust | Keep the brief phone placeholder and desktop shortcut. Wait for the search handler before enabling its trigger. |
| Company summary, mobile grid and dated price comparisons | Adjust | Keep the valuation shortcut, dates, grid and removal of misleading bars. Lead with the estimate, historical growth and target. Keep reverse DCF in Valuation. |
| Valuation scenario and assumptions | Keep | Visible inputs, the year-five earnings label, focus handling and announced recalculations make assumptions easier to inspect. |
| Compare | Adjust | Keep chart switching on phones, valuation dates and share alignment. Default to historical revenue growth and offer implied growth in the same view. |
| Portfolio | Adjust | Keep the sample, paste focus and mobile export order. Lead with the weighted fair value gap and coverage, including on the export. Retain implied growth as supporting data. |
| Feed | Keep | Full headlines, scrollable topics, dates and retry labels help readers assess filings before opening them. |
| Filing cadence control | Keep | Prevent premature clicks. Apply the same principle to filing alerts while the account loads. |
| Community thesis privacy | Keep | Revocable public content needs private, uncached responses. |
| CI dependency order and fixture build in checks, package scripts, Next config, valuation snapshots and scenario fixtures | Keep | Reproducible offline builds need isolated data and fixture dates. Production retains its freshness checks. |
| Account, filing, Arena, privacy, quota, discovery and Feed browser regressions | Keep | These check account state, access boundaries, period labels and topic selection independently of the positioning. |
| Mobile research, portfolio and chart browser tests | Adjust | Keep mobile navigation, sort and export checks. Cover historical and optional implied growth, fiscal-year selection and column preferences. |

## Reading the figures

- Five consecutive fiscal labels span four annual growth intervals. Shorter histories use their actual span. Trailing figures stay out of annual charts. Missing years are gaps, and growth from losses is unavailable.
- EPS here uses net income divided by diluted shares. FCF per share uses operating cash flow less capital spending. True FCF also deducts stock compensation. Featured charts use fiscal years, while the screener can use trailing cash flow.
- Equity-based financial businesses show book value per share and net margin in place of operating cash flow and operating margin. ROIC uses the existing quality calculation and its 21% normalized tax assumption.
- The sensitivity chart changes the discount rate by two percentage points either way with the operating target fixed. Bank scenarios rerun the bank model with starting returns on tangible equity moved by two points within its limits. These illustrative cases do not assign probabilities or alter published valuations.
- The largest tested effect comes from the matching valuation record. The overview explains missing estimates and keeps the date of the model comparison distinct from newer quotes.
