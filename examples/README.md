# Amber Public API Examples

Runnable, zero-dependency scripts using Amber's keyless read-only SEC EDGAR API (`https://amberstocks.com/api/public/*`).

## Screen True Free Cash Flow leaders

```bash
python3 examples/screen_true_fcf.py
```

Fetches Amber's live screener dataset, filters for companies generating at least 20% True Free Cash Flow margin (FCF minus Stock-Based Compensation) with net share reduction, and prints a formatted summary table with links to each company's SEC breakdown on [amberstocks.com](https://amberstocks.com).
