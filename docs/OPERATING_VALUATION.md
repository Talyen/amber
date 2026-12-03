# Five-year company valuation

Amber estimates a future USD price per share for eligible large, profitable operating companies. The five-year estimate combines a forecast from operating earnings with a growth-at-a-reasonable-price estimate. The latter can move the operating estimate by at most 40% of the starting share price. The company page shows the five-year price discounted back to the snapshot date at the reference rate. The entry ceiling applies an additional 20% discount to that present estimate.

On the company valuation tab, the five-year target is the estimated future share price. The snapshot-date fair value discounts that target to the formation close. The entry ceiling shows the price that would give a further 20% discount. The Underpriced screener compares the estimate with the price at the valuation close. It shows covered companies with at least $100 billion in formation capitalization, positive historical revenue growth, and at least a 20% discount. The API includes the dated comparison in `underpriced_valuation_basis`. Other companies retain their existing valuation method.

The operating model has been tested on historical development data. Amber selected the model on historical price accuracy. Independent long-term benchmark outperformance remains unverified. See the [research decision and archived protocol](VALUATION_RESEARCH_PLAN.md).

## Refreshing the published valuations

Use a qualified, dated packet from the research refresh and the qualification digest it returns. For a new packet run:

```sh
pnpm valuation:publish-operating-book /path/to/qualified-packet --qualification-sha256 "$QUALIFICATION_SHA256"
```

Review the changed snapshot and digest together and use Amber’s normal release checks. Serving the resulting valuations requires neither the private packet nor a database connection for the model. The company JSON field `operatingValuation` and the company MCP report also expose the estimates.
