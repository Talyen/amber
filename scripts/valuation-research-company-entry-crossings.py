"""Check new quotes against a dated company's existing five-year entry ceiling."""

import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from hashlib import sha256
import json
import math
from pathlib import Path
import re
import runpy
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo

HERE = Path(__file__).resolve().parent
NEW_YORK = ZoneInfo("America/New_York")
NASDAQ_VENUES = {"NMS", "NGM", "NCM"}


def digest(raw):
    return sha256(raw).hexdigest()


def read(path):
    return json.loads(path.read_bytes())


def rows(book):
    return [company for company in book["companies"] if company.get("passesOperatingScreen")]


def official_leads(archive, day, book):
    prefix = day.strftime("%Y%m%d")
    receipt = read(archive / f"{prefix}.cta-source.json")
    price = runpy.run_path(str(HERE / "valuation-research-cta-price-screen.py"))
    tape = price["primary_participant_closes"](archive / f"{prefix}.csv.gz", day.isoformat())
    if (tape["sourceSha256"], tape["bytes"]) != (receipt["sha256"], receipt["uncompressedBytes"]):
        raise ValueError("The CTA archive does not match its source receipt.")
    wanted = {row["ticker"] for row in rows(book)}
    return tape | {"quotes": {ticker: lead for ticker, lead in tape["quotes"].items() if ticker in wanted}}


def score(book, quotes):
    if not (quotes["valuationSha256"] == book["snapshotSha256"]
            and quotes["formation"] == book["formation"] < quotes["session"]):
        raise ValueError("The quote file must reference the same valuation and a later session.")
    results = []
    for company in rows(book):
        ticker = company["ticker"]
        ceiling = next(h["entryCeilingUsdPerShare"] for h in company["horizons"] if h["years"] == 5)
        prior = company["quoteUsdPerShare"]
        quote = quotes["quotes"].get(ticker, {"status": "missing-quote"})
        latest = quote.get("close")
        if quote.get("status") not in {"nyse-primary-close", "nasdaq-corroborated-display-close"}:
            latest = None
        if latest is None or ceiling is None:
            state = "unresolved"
        elif (prior <= ceiling) == (latest <= ceiling):
            state = "still-below-ceiling" if latest <= ceiling else "still-above-ceiling"
        else:
            state = "entered" if latest <= ceiling else "exited"
        results.append({"ticker": ticker, "status": state, "quoteStatus": quote["status"],
                        "estimatedMarketCapAtFormation": company["estimatedMarketCapUsd"],
                        "priorClose": prior, "newClose": latest, "fiveYearEntryCeiling": ceiling,
                        "basis": company["filing"]["basis"]})
    return {"scope": "Quote comparison using frozen valuation and capitalization inputs",
            "valuationSession": quotes["formation"], "quoteSession": quotes["session"],
            "valuationSha256": quotes["valuationSha256"], "coverage": dict(Counter(r["status"] for r in results)),
            "rows": results}


def chart_marks(chart, ticker, venue, first, last):
    result, = chart["chart"]["result"]
    metadata = result["meta"]
    valid_venues = NASDAQ_VENUES if venue == "NASDAQ" else {"NYQ"}
    if (metadata["symbol"] != ticker or metadata["currency"] != "USD"
            or metadata["exchangeName"] not in valid_venues):
        raise ValueError("class or exchange mismatch")
    values = result["indicators"]["quote"][0]["close"]
    sessions = [datetime.fromtimestamp(stamp, NEW_YORK).date() for stamp in result["timestamp"]]
    marks = dict(zip(sessions, values, strict=True))
    splits = result.get("events", {}).get("splits", {}).values()
    if any(first < datetime.fromtimestamp(split["date"], NEW_YORK).date() <= last for split in splits):
        raise ValueError("split between quotes")
    if len(marks) != len(sessions) or not all(math.isfinite(marks[d]) and marks[d] > 0 for d in (first, last)):
        raise ValueError("first or last session missing")
    return marks[first], marks[last]


def collect(book, first, day, pins, tape, raw_dir):
    report = read(pins / "report.json")
    pin_bytes = (pins / "class-ledger.json").read_bytes()
    if digest(pin_bytes) != report["classLedgerSha256"] or tape["session"] != day.isoformat():
        raise ValueError("Quote tape or identity ledger does not match its scope.")
    classes = {(pin["cik"], pin["ticker"]): pin for pin in json.loads(pin_bytes) if pin["exactClass"]}
    public = runpy.run_path(str(HERE / "valuation-research-company-public-packet.py"))
    nasdaq = runpy.run_path(str(HERE / "valuation-research-prospective-nasdaq-intake.py"))
    fetch = public["PublicSources"]()
    query = urlencode({"assetclass": "stocks", "fromdate": day - timedelta(days=1), "todate": day, "limit": 5})
    raw_dir.mkdir(exist_ok=False)

    def check(company):
        ticker = company["ticker"]
        pin = classes.get((company["issuerId"], ticker))
        if not pin or pin["exchange"] not in {"NYSE", "NASDAQ"} or not re.fullmatch(r"[A-Z0-9-]+", ticker):
            return ticker, {"status": "unverified-listing"}
        venue = pin["exchange"]
        chart_url = public["quote_url"](ticker, day.isoformat(), (day - first).days)
        evidence = {"chartUrl": chart_url}
        try:
            raw, chart = fetch.get(chart_url, False)
            evidence["chartSha256"] = digest(raw)
            (raw_dir / f"{ticker}-chart.json").write_bytes(raw)
            prior, comparison = chart_marks(chart, ticker, venue, first, day)
            if abs(prior - company["quoteUsdPerShare"]) >= 0.005:
                return ticker, {"status": "formation-quote-differs", **evidence}
            if venue == "NYSE":
                lead = tape["quotes"].get(ticker)
                close = float(lead["close"]) if lead and lead["venue"] == "NYSE" else None
                status = "nyse-primary-close"
            else:
                url = f"https://api.nasdaq.com/api/quote/{ticker}/historical?{query}"
                evidence["nasdaqUrl"] = url
                with urlopen(Request(url, headers=nasdaq["HEADERS"]), timeout=15) as response:
                    raw = response.read(32769)
                if len(raw) > 32768:
                    raise ValueError("NASDAQ response exceeded limit")
                evidence["nasdaqSha256"] = digest(raw)
                (raw_dir / f"{ticker}-nasdaq.json").write_bytes(raw)
                record = nasdaq["close_and_volume"](raw, ticker, day)
                close = float(record[0]) if record else None
                status = "nasdaq-corroborated-display-close"
            if close is None or not math.isfinite(close) or abs(close - comparison) >= 0.005:
                return ticker, {"status": "new-quote-unavailable-or-differs", **evidence}
            return ticker, {"status": status, "close": close, **evidence}
        except (OSError, ValueError, KeyError, TypeError, IndexError, ArithmeticError) as error:
            return ticker, {"status": "source-unavailable", "reason": str(error), **evidence}

    with ThreadPoolExecutor(max_workers=4) as pool:
        quotes = dict(pool.map(check, rows(book)))
    return {"valuationSha256": book["snapshotSha256"], "formation": first.isoformat(), "session": day.isoformat(),
            "ctaSourceSha256": tape["sourceSha256"], "classLedgerSha256": digest(pin_bytes), "quotes": quotes}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("book", type=Path, help="JSON from valuation:company --json with the full company roster")
    parser.add_argument("quotes", type=Path, help="read retained quotes or create this file when collecting")
    parser.add_argument("--collect", nargs=4, metavar=("SESSION", "PRIOR_PINS", "CTA_ARCHIVE", "RAW_DIRECTORY"))
    args = parser.parse_args()
    book = read(args.book)
    if args.collect:
        session, pins, cta_archive, raw_dir = args.collect
        day = date.fromisoformat(session)
        first = date.fromisoformat(book["formation"])
        refresh = runpy.run_path(str(HERE / "valuation-research-refresh-company.py"))
        close = refresh["exchange_close"](session, read(refresh["RESEARCH"] / "prospective-calendar.json"))
        if day <= first or close > datetime.now(timezone.utc) or args.quotes.exists():
            parser.error("collect a later completed session into a new quote file")
        quotes = collect(book, first, day, Path(pins), official_leads(Path(cta_archive), day, book), Path(raw_dir))
        args.quotes.write_text(json.dumps(quotes, indent=2, sort_keys=True, allow_nan=False) + "\n")
    print(json.dumps(score(book, read(args.quotes)), indent=2, sort_keys=True, allow_nan=False))
