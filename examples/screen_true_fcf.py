#!/usr/bin/env python3
"""Query Amber's keyless public SEC EDGAR screener for True FCF buyback leaders."""

import json
import urllib.request

API_URL = (
    "https://amberstocks.com/api/v1/screener"
    "?lens=buyback-cannibals&minTrueFcfMargin=20&limit=50"
)


def main() -> None:
    req = urllib.request.Request(
        API_URL,
        headers={"User-Agent": "amber-examples/1.0 (+https://github.com/Talyen/amber)"},
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        payload = json.loads(resp.read().decode("utf-8"))

    leaders = sorted(payload["companies"], key=lambda c: c["true_fcf_margin_pct"], reverse=True)

    print(f"{'Ticker':<8} {'True FCF %':>10} {'SBC %':>8} {'4Y Share':>10}  URL")
    print("-" * 72)
    for row in leaders[:15]:
        ticker = row["ticker"]
        print(
            f"{ticker:<8} "
            f"{row['true_fcf_margin_pct']:>9.1f}% "
            f"{row['sbc_pct_revenue']:>7.1f}% "
            f"{row['net_dilution_4y_cagr_pct']:>+9.1f}%  "
            f"https://amberstocks.com/t/{ticker}/sbc"
        )


if __name__ == "__main__":
    main()
