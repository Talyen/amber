# Five-year company valuation preview

Amber estimates a future USD price per share for eligible large, profitable operating companies. The five-year estimate combines a forecast from operating earnings with a growth-at-a-reasonable-price estimate. The latter can move the operating estimate by at most 40% of the starting share price. The company page shows the five-year price discounted back to the snapshot date at the reference rate. The entry ceiling applies an additional 20% discount to that present estimate.

Run the development server with a verified research packet on Node 24.

```sh
AMBER_OPERATING_PREVIEW_DIR=/path/to/dated-packet \
AMBER_OPERATING_PREVIEW_QUALIFICATION_SHA256=<receipt-digest> \
pnpm dev --hostname 127.0.0.1
```

Use the packet and independently retained qualification digest produced by the Amber research refresh. November 30 and December 1, 2026 parity fixtures can also be verified against the bundled receipt. A filing and a dated market quote are required for the same issuer and share class. No database connection is needed for the static product sample.

Open `/t/NVDA/valuation` or `/internal/valuation-research`. The company JSON field `operatingValuationShadow` and company MCP response expose the same dated estimates. Production continues to serve the incumbent while independent evaluation is pending. Only one long horizon needs to qualify. Five years is the primary candidate, and seven years remains exploratory.
