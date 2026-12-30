# amber-finance

Zero-dependency Python client for the [Amber](https://amberstocks.com) free SEC EDGAR API: stock-based compensation (SBC) screener, True Free Cash Flow (FCF minus SBC), Reverse DCF implied growth, 10-K/10-Q filing diffs, and Form 4 open-market insider buys with no API key required.

## Install

```bash
pip install amber-finance
```

Or install directly from the repository:

```bash
pip install "git+https://github.com/Talyen/amber#subdirectory=clients/python"
```

## Quickstart

```python
import amber_finance as amber

nvda = amber.get_company("NVDA")
print(nvda["metrics"]["true_fcf_margin_pct"], nvda["officialValuation"])

screen = amber.screen_companies(lens="cash-machines", min_true_fcf_margin=20, max_sbc_pct=5, limit=10)
for row in screen["companies"]:
    print(row["ticker"], row["true_fcf_margin_pct"])

# Curated lenses in their own ranking
buybacks = amber.get_lenses("buyback-cannibals", limit=10)

# Sector medians and company-vs-median gap
semi = amber.get_sectors("semiconductors", ticker="NVDA")

# CSV screener export
csv_text = amber.screen_companies(lens="cash-machines", format="csv", limit=25)

signals = amber.get_signals(signal_type="insiders", limit=10)
for buy in signals["insider_buys"]:
    print(buy["ticker"], buy["insider_name"], buy["total_value_m"])  # USD millions
```

## Publishing to PyPI

Automated releases run via [`.github/workflows/publish-python-client.yml`](../../.github/workflows/publish-python-client.yml) using PyPI Trusted Publishing when pushing a `python-v*` tag or triggering the workflow manually.

Manual upload:

```bash
cd clients/python
python3 -m build
python3 -m twine upload dist/*
```

## License

Source-available for personal, educational, and non-commercial use only. Commercial use, reproduction, or redistribution is prohibited without written permission. See [LICENSE](./LICENSE).
