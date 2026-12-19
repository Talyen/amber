#!/usr/bin/env python3
"""Query Amber's keyless public SEC EDGAR screener for True FCF buyback leaders."""

import json
import urllib.request

API_URL = "https://amberstocks.com/api/public/screener"


def main() -> None:
    req = urllib.request.Request(
        API_URL,
        headers={"User-Agent": "amber-examples/1.0 (+https://github.com/Talyen/amber)"},
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        payload = json.loads(resp.read().decode("utf-8"))

    companies = payload.get("companies", payload if isinstance(payload, list) else [])
    leaders = [
        c
        for c in companies
        if (c.get("trueFcfMargin") or 0) >= 20
        and (c.get("netDilutionCagr") or 0) < -1
        and (c.get("revenue") or 0) >= 500
    ]
    leaders.sort(key=lambda c: c.get("trueFcfMargin") or 0, reverse=True)

    print(f"{'Ticker':<8} {'True FCF %':>10} {'SBC %':>8} {'4Y Share':>10}  URL")
    print("-" * 72)
    for row in leaders[:15]:
        ticker = row["ticker"]
        print(
            f"{ticker:<8} "
            f"{row.get('trueFcfMargin', 0):>9.1f}% "
            f"{row.get('sbcPctRevenue', 0):>7.1f}% "
            f"{row.get('netDilutionCagr', 0):>+9.1f}%  "
            f"https://amberstocks.com/t/{ticker}/sbc"
        )


if __name__ == "__main__":
    main()
