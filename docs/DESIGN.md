# Designing Amber

**Give the reader a clear first answer and a natural way to ask the next question.**

Someone looking at Apple may start with “How does the price compare with Amber’s estimate?” A price, an estimate and a percentage gap can answer that at a glance. Selecting the estimate should take them to the assumptions. From there they can change the inputs or check the underlying filings. Each step earns the next level of detail.

## Let the work explain the interface

In Amber, a diegetic interface means that the research itself carries the controls and feedback. A column heading sorts its values and shows the direction. A selected year highlights the corresponding bars across charts. A ticker has a remove control beside it. The reader learns by working directly with the data.

Prefer a familiar interaction over a sentence explaining how to use it. If a control needs a permanent hint, first try a clearer label, a better position or a more obvious response. If the feature still needs a sales pitch, consider removing it.

## Reveal detail as the question changes

| Reader’s question | Where the answer belongs | Example |
| --- | --- | --- |
| What matters here? | In the first view | Show the close, fair value and gap together. Align comparable numbers. |
| What changes if I act? | On the object being changed | Show the active lens and update the rows. Keep the selection visible. |
| How do I do this? | At the point of action | One Import button reveals a paste field and a CSV choice. |
| Why did that fail? | Beside the attempted action | A duplicate ticker gets a short explanation. A failed search can be cleared without losing the screen. |
| How was this calculated? | One deliberate step deeper | Link the estimate to its assumptions and the analysis to its source filing. |

Progressive disclosure has a limit. **Keep information visible when leaving it out would change the reader’s interpretation or make an action unsafe.** A stale quote needs context beside the price. A missing value must be distinguishable from zero. A chart must preserve magnitude and sign. Explain a consequential, irreversible action before it happens. Essential information must work with touch and keyboard as well as a pointer.

## Edit for attention

- Start each screen with the decision the reader is trying to make. Give the most useful comparison or action the strongest visual emphasis.
- Use alignment, spacing, type and consistent units to show relationships. Reserve color for meaning. Keep labels close to their values.
- Keep useful density. A well-aligned table can make ten comparisons easier than ten separate cards. On a phone, keep the selected metric and its context together.
- Remove repetition before adding another panel, badge, tooltip or helper line. Leave unused space alone.
- Keep language specific and human. “Understand any public company in 60 seconds.” gives visitors a reason to start. A permanent count explaining that all five comparison slots are full adds little when the five tickers and their remove controls are already visible.
- Use sentence case. Avoid middle dots and em dashes throughout Amber. Prefer layout, natural phrasing and short sentences.

## Reading the figures

- Five consecutive fiscal labels span four annual growth intervals. Shorter histories use their actual span. Trailing figures stay out of annual charts. Missing years are gaps, and growth from losses is unavailable.
- EPS here uses net income divided by diluted shares. FCF per share uses operating cash flow less capital spending. True FCF also deducts stock compensation. Featured charts use fiscal years, while the screener can use trailing cash flow.
- Equity-based financial businesses show book value per share and net margin in place of operating cash flow and operating margin. ROIC uses the existing quality calculation and its 21% normalized tax assumption.
- The sensitivity chart changes the discount rate by two percentage points either way with the operating target fixed. Bank scenarios rerun the bank model with starting returns on tangible equity moved by two points within its limits. These illustrative cases do not assign probabilities or alter published valuations.
- The largest tested effect comes from the matching valuation record. The overview explains missing estimates and keeps the date of the model comparison distinct from newer quotes.

## Review a change

Look at the same data before and after, on desktop and phone. Try the first visit, a populated view, an empty result and recovery from a mistake.

1. What can the reader understand or do more easily now?
2. Which element could disappear without losing that benefit?
3. Can the reader reach the supporting detail, then return without losing their place?
4. Can someone using a keyboard or touch discover and operate the controls?
5. Is every number still honest about its meaning, period, precision and limitations?

If the only benefit is that more information is visible, reconsider the change.
