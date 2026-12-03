"""Screen filed dividend terms against public exchange exceptions and dated reinvestment closes."""

import argparse
import base64
from collections import Counter, defaultdict
from datetime import date, datetime, time, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP
from email.utils import parsedate_to_datetime
import gzip
from hashlib import sha256
import json
from os import link
from pathlib import Path
import runpy
from tempfile import TemporaryDirectory
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo


NYSE_EXCEPTIONS = "https://www.nyse.com/api/nyseservice/v1/trade/ex-date-dividends"
CTA = "https://ftp.nyse.com/cts_summary_files/CTA.Summary.EODSUM."
US_EASTERN = ZoneInfo("America/New_York")
CENT = Decimal("0.01")
CTA_PARSER = runpy.run_path(str(Path(__file__).with_name("valuation-research-cta-price-screen.py")))
CALENDAR = Path(__file__).resolve().parents[1] / "research/valuation/prospective-calendar.json"


def digest(raw):
    return sha256(raw).hexdigest()


def read_exceptions(directory, first, last, collect):
    exceptions = set()
    sources = []
    for field in ("record_date", "ex_date"):
        found = set()
        for page in range(1, 21):
            query = urlencode({field + "_0": first, field + "_1": last, "page": page})
            url = NYSE_EXCEPTIONS + "?" + query
            path = directory / f"nyse-{field}-{page}.json"
            if collect and not path.exists():
                with urlopen(Request(url, headers={"Accept": "application/json"}), timeout=25) as response:
                    contents = response.read(512_001)
                if not contents or len(contents) > 512_000:
                    raise ValueError("NYSE returned an empty or oversized published exception page.")
                json.loads(contents)
                delivery = {"url": url, "observedAt": datetime.now(timezone.utc).isoformat(),
                            "sha256": digest(contents), "body": contents.decode("utf-8")}
                with TemporaryDirectory(prefix=".nyse-exceptions-", dir=directory) as stage:
                    record = Path(stage) / path.name
                    record.write_text(json.dumps(delivery), encoding="utf-8")
                    try:
                        link(record, path)
                    except FileExistsError:
                        pass
            delivery = json.loads(path.read_bytes())
            contents = delivery["body"].encode()
            observed = datetime.fromisoformat(delivery["observedAt"])
            if delivery["url"] != url or delivery["sha256"] != digest(contents) or (
                    observed > datetime.now(timezone.utc) or observed.astimezone(US_EASTERN).date() <= date.fromisoformat(last)):
                raise ValueError("The NYSE exception page lacks a valid date-bound source receipt.")
            data = json.loads(contents)
            total = data["count"]
            if page == 1:
                count = total
            if count != total or not isinstance(count, int) or count < 0:
                raise ValueError("The NYSE exception count changed during the requested window.")
            for row in data["results"]:
                entry = (row["issue_symbol"], row["record_date"], row["ex_date"], row["pay_date"], row["is_cancelled"])
                if entry in found:
                    raise ValueError("NYSE returned overlapping pages for the same filter.")
                found.add(entry)
                if row[field] is not None and not first <= row[field] <= last:
                    raise ValueError("NYSE returned an exception outside the requested date filter.")
            sources.append({key: delivery[key] for key in ("url", "sha256", "observedAt")})
            if len(found) == count:
                break
            if len(found) > count or not data["results"]:
                raise ValueError("NYSE did not deliver the complete exception window.")
        else:
            raise ValueError("NYSE exception coverage exceeds the requested page limit.")
        exceptions.update(found)
    return sorted(exceptions, key=str), sources


def recorded_chart(holding, directory, sessions):
    path = directory / f"chart-{holding['ticker']}.json"
    pinned = json.loads(path.read_bytes())
    raw = gzip.decompress(base64.b64decode(pinned["gzipBase64"], validate=True))
    if digest(raw) != pinned["sha256"] or pinned["sha256"] != holding["chartSha256"]:
        raise ValueError("The chart payload changed after screening the holdings.")
    source = json.loads(raw, parse_float=Decimal)["chart"]["result"][0]
    meta = source["meta"]
    if (meta["symbol"] != holding["ticker"].replace(".", "-") or meta["currency"] != "USD" or
            meta["exchangeName"] != "NYQ" or meta["instrumentType"] != "EQUITY" or
            meta["exchangeTimezoneName"] != "America/New_York" or holding["exchange"] != "NYSE"):
        return {}
    quote = source["indicators"]["quote"][0]
    marks = {}
    for timestamp, close, volume in zip(source["timestamp"], quote["close"], quote["volume"]):
        day = datetime.fromtimestamp(timestamp, tz=US_EASTERN).date().isoformat()
        if day not in sessions or not isinstance(close, (int, Decimal)) or close <= 0 or not volume or volume <= 0:
            continue
        if day in marks:
            raise ValueError("The chart repeats an official session.")
        marks[day] = Decimal(close)
    if source.get("events", {}).get("splits"):
        return {}
    return marks


def cta_day(directory, day, tickers, early):
    stamp = day.replace("-", "")
    quote = directory / f"{stamp}.csv.gz"
    manifest = directory / f"{stamp}.cta-source.json"
    if not manifest.exists():
        return None
    receipt_bytes = manifest.read_bytes()
    pin = json.loads(receipt_bytes)
    raw = gzip.decompress(quote.read_bytes())
    observed = datetime.fromisoformat(pin["observedAt"])
    release = parsedate_to_datetime(pin["sourceLastModified"])
    expected_close = datetime.combine(date.fromisoformat(day), time(13 if early else 16), US_EASTERN)
    if not (pin["url"] == CTA + stamp + ".csv" and pin["sourceEtag"] and digest(raw) == pin["sha256"] and
            len(raw) == pin["uncompressedBytes"] and expected_close < release <= observed <= datetime.now(timezone.utc)):
        raise ValueError(f"CTA published file or release timing disagrees with the source receipt for {day}.")
    consolidated, participants = CTA_PARSER["read_summaries"](raw, day, tickers)
    return consolidated, participants, {"source": pin["url"], "sourceSha256": pin["sha256"], "receiptSha256": digest(receipt_bytes)}


def compare(inputs, collect, cta_directory=None):
    holdings_dir, filing_path, price_dir = inputs
    cta_directory = cta_directory or price_dir
    holdings_bytes = (holdings_dir / "report.json").read_bytes()
    filing_bytes = filing_path.read_bytes()
    holdings = json.loads(holdings_bytes)
    filings = json.loads(filing_bytes)
    if filings["reportSha256"] != digest(holdings_bytes):
        raise ValueError("The filing matches belong to another holdings report.")
    calendar_bytes = CALENDAR.read_bytes()
    calendar = json.loads(calendar_bytes)
    first, last = holdings["from"], holdings["through"]
    if not calendar["from"] <= first <= last <= calendar["through"]:
        raise ValueError("The requested dates fall outside the exchange calendar coverage.")
    day = date.fromisoformat(first)
    end = date.fromisoformat(last)
    sessions = []
    closed = set(calendar["closed"])
    while day <= end:
        if day.weekday() < 5 and day.isoformat() not in closed:
            sessions.append(day.isoformat())
        day += timedelta(days=1)
    if not sessions or sessions != holdings["sessions"]:
        raise ValueError("The archived sessions disagree with the exchange calendar coverage.")
    preceding = dict(zip(sessions[1:], sessions))
    exceptions, exception_pins = read_exceptions(price_dir, first, last, collect)
    positions = {row["securityId"]: row for row in holdings["rows"]}
    by_day = defaultdict(list)
    for row in filings["results"]:
        if row["status"] in ("record-date-agrees", "explicit-ex-date"):
            by_day[row["date"]].append(row)
    results = []
    for day, group in sorted(by_day.items()):
        if day not in sessions:
            raise ValueError("The dividend date falls outside the archived exchange sessions.")
        price_source = cta_day(cta_directory, day, {claim["ticker"] for claim in group}, day in calendar["earlyCloses"])
        for claim in group:
            ticker = claim["ticker"]
            holding = positions[claim["securityId"]]
            if ticker != holding["ticker"] or claim["cik"] != holding["issuerId"]:
                raise ValueError("Filing and price leads disagree on the original security.")
            chart = recorded_chart(holding, holdings_dir / "sources", sessions)
            record = chart.get(day)
            previous_close = chart.get(preceding.get(day))
            common = any(proof["commonClassMentioned"] for proof in claim["evidence"])
            amount, = {Decimal(proof["amountPerShare"]) for proof in claim["evidence"]}
            symbol = ticker.upper().replace("-", ".").replace(" ", ".")
            exception_leads = [
                row for row in exceptions if row[0].upper().replace("-", ".").replace(" ", ".") == symbol and day in row[1:3]
            ]
            status = "no-cta-file"
            price = None
            price_pin = None
            if price_source:
                consolidated, participants, price_pin = price_source
                reason, market = CTA_PARSER["compare"](ticker, None, consolidated, participants)
                status = reason
                if reason == "primary-participant-close" and market["listingVenue"] != "NYSE":
                    status = "primary-venue-disagreement"
                elif reason == "primary-participant-close":
                    price, = map(Decimal, market["primaryParticipantLast"])
                    status = "price-source-disagreement"
                    if record is not None and price.quantize(CENT, rounding=ROUND_HALF_UP) == record.quantize(CENT, rounding=ROUND_HALF_UP):
                        status = "matched-primary-close"
            date_status = "requires-session-review"
            if not exception_leads and claim["status"] == "explicit-ex-date":
                date_status = "filed-ex-date"
            elif (not exception_leads and day >= "2024-05-29" and common and previous_close and
                  amount < previous_close * Decimal("0.25") and all(proof["recordDate"] == day for proof in claim["evidence"])):
                date_status = "consistent-with-ordinary-ex-date-rule"
            results.append({
                "ticker": ticker, "securityId": claim["securityId"], "cik": claim["cik"], "classId": holding["classId"],
                "session": day, "cashPerShare": str(amount), "chartClose": str(record) if record is not None else None,
                "primaryClose": str(price) if price is not None else None, "closeStatus": status, "dateStatus": date_status,
                "candidate": common and status == "matched-primary-close" and date_status != "requires-session-review",
                "commonShareDeclaration": common, "exchangeExceptions": exception_leads,
                "chartSha256": holding["chartSha256"], "cta": price_pin,
                "filingProofs": [{"source": item["source"], "sha256": item["sha256"]} for item in claim["evidence"]],
            })
    return {
        "schemaVersion": 1, "scope": "NYSE cash reinvestment inputs on the November holdings rehearsal. Portfolio wealth scoring remains pending.",
        "holdingScreenSha256": digest(holdings_bytes), "filingScreenSha256": digest(filing_bytes), "calendarSha256": digest(calendar_bytes),
        "exceptionSources": exception_pins, "exceptionsWithExplicitDate": sum(row[2] is not None for row in exceptions),
        "closeCounts": dict(Counter(row["closeStatus"] for row in results)),
        "dateCounts": dict(Counter(row["dateStatus"] for row in results)),
        "candidateInputs": sum(row["candidate"] for row in results), "results": results,
    }


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("holdings", type=Path)
    cli.add_argument("filings", type=Path)
    cli.add_argument("prices", type=Path)
    cli.add_argument("--collect-exceptions", action="store_true", help="archive the required public NYSE report pages")
    cli.add_argument("--cta-directory", type=Path, help="read verified CTA files from the shared session archive")
    args = cli.parse_args()
    print(json.dumps(compare((args.holdings, args.filings, args.prices), args.collect_exceptions, args.cta_directory), indent=2))
