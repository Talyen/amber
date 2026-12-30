# Amber Public API Examples

Runnable, zero-dependency scripts using Amber's keyless read-only SEC EDGAR API (`https://amberstocks.com/api/v1/*`).

## Screen True Free Cash Flow leaders

```bash
python3 examples/screen_true_fcf.py
```

Queries Amber's Buybacks lens for companies shrinking their share count with at least a 20% True Free Cash Flow margin (FCF minus stock-based compensation), and prints a formatted summary table with links to each company's SEC breakdown on [amberstocks.com](https://amberstocks.com).
