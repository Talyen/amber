"""Replay June forecasts with the published bank input builder.

Pass a directory containing TICKER-{facts,price,submissions}.json and the SEC
submission shards covering April-June of each formation year.
"""
import argparse
from datetime import date, datetime, timezone
import json
from pathlib import Path
import runpy
from zoneinfo import ZoneInfo

bank = runpy.run_path(str(Path(__file__).with_name("valuation-bank-packet.py")))
YEARS = range(2015, 2022)
ISSUERS = {"JPM": "19617", "BAC": "70858", "WFC": "72971", "C": "831001", "USB": "36104",
           "FHN": "36966", "WTFC": "1015328", "ZION": "109380"}


def filing_catalog(root, ticker):
    filings = json.loads((root / f"{ticker}-submissions.json").read_text())["filings"]
    keys = ("accessionNumber", "acceptanceDateTime", "reportDate", "form")
    recent = {key: list(filings["recent"][key]) for key in keys}
    for shard in filings["files"]:
        if any(shard["filingTo"] >= f"{y}-04-01" and shard["filingFrom"] <= f"{y}-06-30" for y in YEARS):
            archive = json.loads((root / shard["name"]).read_text())
            for key in keys:
                recent[key].extend(archive[key])
    return {"filings": {"recent": recent}}


def date_at(ts):
    return datetime.fromtimestamp(ts, timezone.utc).date().isoformat()


def june_close(quotes, year):
    last = max((day for day in quotes if day <= f"{year}-06-30"), default=None)
    if last and (date(year, 6, 30) - date.fromisoformat(last)).days <= 4:
        return {"date": last, "close": quotes[last]}
    raise bank["Unavailable"]("June closing price unavailable.")


def build(root):
    rows, excluded = [], []
    for ticker, cik in ISSUERS.items():
        catalog = filing_catalog(root, ticker)
        facts = json.loads((root / f"{ticker}-facts.json").read_text())["facts"]
        chart = json.loads((root / f"{ticker}-price.json").read_text())["chart"]
        history = chart["result"][0]
        quotes = {date_at(ts): close for ts, close in zip(history["timestamp"], history["indicators"]["quote"][0]["close"])
                  if isinstance(close, (int, float)) and close > 0}
        for year in YEARS:
            try:
                formation = june_close(quotes, year)["date"]
                cutoff = datetime.fromisoformat(formation + "T16:00:00").replace(tzinfo=ZoneInfo("America/New_York"))
                exchange = "Nasdaq" if ticker in ("WTFC", "ZION") else "NYSE"
                identity = {"ticker": ticker, "cik": cik.zfill(10), "securityId": f"{exchange}:{ticker}"}
                row = bank["bank_inputs"](identity, facts, chart, formation, cutoff, catalog)
                if row["financialPeriod"] != f"{year}-03-31":
                    raise bank["Unavailable"]("Latest first-quarter filing unverified.")
                if any(date_at(event["date"]) > formation for event in history.get("events", {}).get("splits", {}).values()):
                    raise bank["Unavailable"]("Later split requires formation share-basis reconciliation.")
                row["outcome"] = june_close(quotes, year + 5)
                rows.append(row)
            except bank["Unavailable"] as error:
                excluded.append([ticker, year, str(error)])
    return {"scope": "Five original large US banks and three additional US banks on Amber's December 2026 roster. "
                     "June formations 2015-2021. Survivor-selected development sample with overlapping periods.",
            "source": "SEC Company Facts, SEC submissions and archived Yahoo Finance USD share closes.",
            "rows": rows, "excluded": excluded}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sources", type=Path, nargs="?", default=Path(".valuation-backtest/bank-payout-replay-2026-12-03"))
    parser.add_argument("output", type=Path, nargs="?")
    args = parser.parse_args()
    panel = build(args.sources)
    (args.output or args.sources / "panel.json").write_text(json.dumps(panel, indent=2) + "\n")
    print(f"Built {len(panel['rows'])} observations, excluded {len(panel['excluded'])}.")
