"""Verify frozen entry prices for potential Nasdaq-listed exits using public price tables."""

import argparse
from collections import Counter
from decimal import Decimal
from gzip import decompress
from hashlib import sha256
import json
from math import fsum
from pathlib import Path
import re
import runpy


HERE = Path(__file__).parent
ALERTS = runpy.run_path(str(HERE / "valuation-research-historical-nasdaq-alerts.py"))
table = runpy.run_path(str(HERE / "valuation-research-pilot-child-cash.py"))["table"]


def chart_prices(raw, location):
    canonical = f'<link rel="canonical" href="{location}"'.encode()
    if canonical not in raw or b'>Inactive</span>' not in raw:
        raise ValueError(f"The price history does not identify the expected inactive listing: {location}")
    result = {}
    for row in table(raw):
        if len(row) != 8 or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", row[0]):
            continue
        day, close, volume = row[0], Decimal(row[4].replace(",", "")), int(row[6].replace(",", ""))
        if day in result or not close.is_finite() or close <= 0 or volume <= 0:
            raise ValueError(f"Unexpected OHLC row for {location} on {day}")
        result[day] = {"close": str(close), "volume": volume}
    if not result:
        raise ValueError(f"No eligible dated prices for {location}")
    return result


def compare(quotes, day, reference):
    row = quotes.get(day)
    if row is None:
        return {"status": "date-unavailable", "frozenClose": str(reference)}
    status = "exact-match" if Decimal(row["close"]) == Decimal(str(reference)) else "close-difference"
    return {"status": status, "frozenClose": str(reference), **row}


def screen(root):
    scope = ALERTS["SCOPE"]
    study = root / scope
    formation, formation_sha = ALERTS["read_json"](study / "formation.json")
    coverage, coverage_sha = ALERTS["read_json"](study / "private-market-positions.json")
    registered, alert_sha = ALERTS["read_json"](ALERTS["RESEARCH"] / f"{scope}-nasdaq-alerts.json")
    if formation_sha != coverage["formationSha256"] or formation_sha != registered["formationSha256"] or coverage_sha != registered["coverageSha256"]:
        raise ValueError("The frozen formation, exit flags and alert receipt differ")
    window = registered["publicationWindow"]
    matched, indexes, _ = ALERTS["matched_headlines"](study / "nasdaq-action-headlines", formation["securities"],
                                                      window["first"], window["last"])
    if {str(year): pin for year, pin in indexes.items()} != registered["indexes"]:
        raise ValueError("The alert indexes differ from the registered receipt")

    decision = formation["policy"]["decisionAt"][:10]
    entry = formation["policy"]["scheduledEntryAt"][:10]
    results = {}
    targets = [row for row in coverage["positions"] if row["size"] in {"mid", "small"}
               and row["secPotentialCommonShareExit"] and row["doltEntry"] and not row["ctaEntry"] and row["securityId"] in matched]
    for row in sorted(targets, key=lambda row: row["ticker"]):
        ticker, security = row["ticker"], row["securityId"]
        if not re.fullmatch(r"[A-Z0-9]+", ticker):
            raise ValueError(f"Unsupported listing symbol: {ticker}")
        url = f"https://chartexchange.com/symbol/nasdaq-{ticker.lower()}/historical/"
        raw = decompress((study / "chartexchange-exit-entries" / f"{ticker}.html.gz").read_bytes())
        quotes = chart_prices(raw, url)
        results[security] = {"ticker": ticker, "size": row["size"], "url": url, "sha256": sha256(raw).hexdigest(),
                             "firstQuote": min(quotes), "lastQuote": max(quotes), "sessions": len(quotes),
                             "decision": compare(quotes, decision, row["decisionPrice"]),
                             "entry": compare(quotes, entry, row["closes"][entry])}
    entry_matches = {security for security, row in results.items() if row["entry"]["status"] == "exact-match"}
    paired_matches = {security for security in entry_matches if results[security]["decision"]["status"] == "exact-match"}
    weights = {key: fsum(abs(weight) for sid, weight in comparison["differentialWeights"].items() if sid in paired_matches)
               for key, comparison in registered["comparisons"].items()}
    return {"schemaVersion": 1, "formationSha256": formation_sha, "coverageSha256": coverage_sha, "alertReceiptSha256": alert_sha,
            "decisionSession": decision, "entrySession": entry, "targets": len(targets),
            "entryStatusCounts": dict(Counter(row["entry"]["status"] for row in results.values())),
            "bothClosesMatchBySize": dict(Counter(results[sid]["size"] for sid in sorted(paired_matches))),
            "confirmedBothClosesAbsoluteDifferentialWeight": weights, "positions": results,
            "interpretation": "Agreement corroborates the frozen marks. Review share-class identity, dividends, successor securities and any cash payment separately before scoring wealth."}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    args = parser.parse_args()
    print(json.dumps(screen(args.archive), indent=2, sort_keys=True))
