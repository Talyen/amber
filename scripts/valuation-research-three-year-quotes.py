"""Corroborate batch terminal close inputs for the frozen June 2020 portfolios."""

import argparse
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal
from hashlib import sha256
import json
from pathlib import Path
import runpy
from urllib.parse import quote, urlencode
from xml.etree import ElementTree


HERE = Path(__file__).parent
MARKET = runpy.run_path(str(HERE / "valuation-research-historical-market-sources.py"))
CTA = runpy.run_path(str(HERE / "valuation-research-cta-price-screen.py"))
CHART = runpy.run_path(str(HERE / "valuation-research-historical-chart.py"))
CONTINUING = runpy.run_path(str(HERE / "valuation-research-historical-continuing.py"))
RESEARCH = HERE.resolve().parent / "research" / "valuation"
REGISTRATION = RESEARCH / "historical-ranking-2020q2-three-year-quotes-registration.json"


def read(path, expected=None):
    raw = path.read_bytes()
    digest = sha256(raw).hexdigest()
    if expected is not None and digest != expected:
        raise ValueError(f"The pinned source changed: {path.name}")
    return json.loads(raw), digest


def fund_close_marks(archive, study, day):
    large, _ = read(RESEARCH / "largecap-operating-2023q3-roster.json", study["largeFundReceiptSha256"])
    expanded, _ = read(RESEARCH / "operating-size-horizons-2023q3-expanded-source-receipt.json", study["expandedFundReceiptSha256"])
    filings = {row["fund"].split("-")[0].upper(): (archive / "fundamentals-spy-2023q3" / f"{row['fund']}.xml",
        row["xmlSha256"], row["base"] + "primary_doc.xml") for row in large["funds"] if row["date"] == day}
    for row in expanded["filings"]:
        if row["closeMarksPeriod"] == day:
            filings[row["fund"]] = (archive / "operating-size-horizons-2023q3-expanded/inputs/edgar" /
                f"{row['fund']}-{day}-primary.xml", row["filingSha256"], row["filing"])
    if set(filings) != {"SPY", "IVV", "MDY", "IJR"}:
        raise ValueError("The expected dated fund filings are incomplete")
    marks, sources = defaultdict(list), {}
    for fund, (path, expected, url) in filings.items():
        raw = path.read_bytes()
        if sha256(raw).hexdigest() != expected:
            raise ValueError(f"The original {fund} holdings document changed")
        document = ElementTree.fromstring(raw)
        if document.findtext(".//{*}repPdDate") != day:
            raise ValueError(f"Unexpected holdings period for {fund}")
        count = 0
        for row in document.findall(".//{*}invstOrSec"):
            fields = ("curCd", "units", "fairValLevel", "assetCat", "payoffProfile")
            if tuple(row.findtext(f"{{*}}{field}") for field in fields) != ("USD", "NS", "1", "EC", "Long"):
                continue
            isin = row.find("{*}identifiers/{*}isin")
            shares, value = Decimal(row.findtext("{*}balance")), Decimal(row.findtext("{*}valUSD"))
            if isin is None or shares <= 0 or value <= 0:
                continue
            ticker = row.find("{*}identifiers/{*}ticker")
            marks["ISIN:" + isin.get("value")].append((fund, (value / shares).quantize(Decimal("0.01")),
                ticker.get("value") if ticker is not None else None))
            count += 1
        if count == 0:
            raise ValueError(f"No USD quoted common equity in the {fund} filing")
        sources[fund] = {"url": url, "sha256": expected, "equityMarks": count}
    return marks, sources


def archive_close_marks(archive, formation, days, capture):
    directory = archive / "spy-2020q2-three-year-screen/dolt"
    if capture:
        directory.mkdir(parents=True, exist_ok=True)
    names = sorted({row["ticker"] for row in formation["securities"]})
    sessions = ",".join(f"'{day}'" for day in days)
    revision = formation["policy"]["marketRevision"]

    def batch(item):
        batch_number, start = item
        symbols = ",".join(json.dumps(ticker) for ticker in names[start:start + 100])
        sql = (f"SELECT act_symbol,date,close,volume FROM ohlcv AS OF '{revision}' "
               f"WHERE act_symbol IN ({symbols}) AND date IN ({sessions}) AND volume>0 ORDER BY act_symbol,date LIMIT 500")
        name = f"closes-{batch_number:02d}.json"
        url = MARKET["DOLT_API"] + "?" + urlencode({"q": sql}, quote_via=quote)
        if capture:
            MARKET["archive_response"](directory, name, url, lambda raw: MARKET["dolt_rows"](raw, sql))
        raw = (directory / name).read_bytes()
        return name, {"url": url, "sha256": sha256(raw).hexdigest()}, MARKET["dolt_rows"](raw, sql)

    quotes, sources = {}, {}
    with ThreadPoolExecutor(max_workers=2) as pool:
        for name, pin, rows in pool.map(batch, enumerate(range(0, len(names), 100), 1)):
            sources[name] = pin
            for row in rows:
                key = row["act_symbol"], row["date"]
                close = Decimal(row["close"])
                if key in quotes or row["date"] not in days or close <= 0 or int(row["volume"]) <= 0:
                    raise ValueError("Invalid repeated market close")
                quotes[key] = close
    return quotes, sources


def cross_vendor_quotes(archive, days):
    nasdaq = CHART["NASDAQ"]
    directory, _, registry, _, positions = nasdaq["read_study"](archive)
    first, mark, last = (registry["window"][key] for key in ("first", "terminalMark", "last"))
    nasdaq_requests = {ticker: (ticker, kind, url) for ticker, kind, url in nasdaq["requests"](registry, positions) if kind == "historical"}
    agreed = {}
    for row, request in zip(positions, CHART["requests"](positions, first, last)):
        ticker = row["ticker"]
        chart_pin, chart_raw = nasdaq["read_record"](directory / "public-chart-continuing", *request)
        nasdaq_pin, nasdaq_raw = nasdaq["read_record"](directory / "nasdaq-continuing", *nasdaq_requests[ticker])
        if chart_raw is None or nasdaq_raw is None:
            continue
        chart_response = json.loads(chart_raw)
        original = CHART["screen"](row, chart_response, first, mark, last)
        if original is None:
            continue
        chart = chart_response["chart"]["result"][0]
        quotes = chart["indicators"]["quote"][0]
        chart_close = {CHART["session"](timestamp): close for timestamp, close, volume in
            zip(chart["timestamp"], quotes["close"], quotes["volume"]) if close and close > 0 and volume and volume > 0}
        listing = CONTINUING["payload"](nasdaq_raw)
        if not listing or listing["symbol"] != ticker:
            continue
        trades = (listing.get("tradesTable") or {}).get("rows") or []
        if len(trades) != int(listing["totalRecords"]):
            continue
        close_by_day = {}
        for trade in trades:
            session = CONTINUING["day"](trade["date"])
            if session not in days:
                continue
            if session in close_by_day:
                raise ValueError(f"Repeated Nasdaq close for {ticker} on {session}")
            if CONTINUING["money"](trade["volume"]) and CONTINUING["money"](trade["close"]):
                close_by_day[session] = CONTINUING["money"](trade["close"])
        if all(day in close_by_day and CHART["matches"](chart_close.get(day), close_by_day[day]) for day in days):
            agreed[row["securityId"]] = {"closes": {day: str(close_by_day[day]) for day in days},
                "chartReportsSplit": original["chartReportsSplit"], "chartSha256": chart_pin["sha256"], "nasdaqSha256": nasdaq_pin["sha256"]}
    return agreed, len(positions)


def screen(archive, capture):
    study, registration_sha = read(REGISTRATION)
    published, formation = MARKET["freeze"](archive)
    if published["formationSha256"] != study["formationSha256"]:
        raise ValueError("The three-year source screen has the wrong holdings freeze")
    days = tuple(study[key]["date"] for key in ("forecastExit", "executionExit"))
    benchmark, _ = read(RESEARCH / "pilots/spy-2020q2/benchmark-source-audit.json", study["benchmarkAuditSha256"])
    for reference in benchmark["benchmarks"]:
        horizon = next(row for row in reference["horizons"] if row["years"] == 3)
        if (horizon["forecastExit"], horizon["executionExit"]) != days:
            raise ValueError("The quote session differs from the verified benchmark window")
    marks, fund_sources = fund_close_marks(archive, study, days[0])
    dolt, dolt_sources = archive_close_marks(archive, formation, days, capture)
    independent, chart_sample_size = cross_vendor_quotes(archive, days)
    exchange, exchange_sources = {}, {}
    directory = archive / "spy-2020q2-three-year-screen/cta"
    for day in days:
        basename = day.replace("-", "")
        pinned, _ = read(directory / f"{basename}.cta-source.json")
        closes = CTA["primary_participant_closes"](directory / f"{basename}.csv.gz", day)
        if (closes["sourceSha256"], closes["bytes"]) != (pinned["sha256"], pinned["uncompressedBytes"]):
            raise ValueError(f"The archived exchange close file changed: {day}")
        exchange[day], exchange_sources[day] = closes["quotes"], pinned
    counters, rows = defaultdict(Counter), {}
    for position in formation["securities"]:
        security, ticker, size = (position[key] for key in ("securityId", "ticker", "size"))
        counters[size]["eligible"] += 1
        fund_marks = marks[security]
        matching_fund = fund_marks and len({price for _, price, _ in fund_marks}) == 1 and all(
            symbol is None or symbol == ticker for _, _, symbol in fund_marks)
        cta = [exchange[day].get(ticker) for day in days]
        nominal = [dolt.get((ticker, day)) for day in days]
        cta_matches = all(cta) and cta[0]["venue"] == cta[1]["venue"] and all(
            price is not None and Decimal(close["close"]) == price for close, price in zip(cta, nominal))
        chart = independent.get(security)
        chart_matches = chart is not None and not chart["chartReportsSplit"] and all(
            price is not None and abs(Decimal(chart["closes"][day]) - price) <= Decimal("0.0001") for day, price in zip(days, nominal))
        class_matches = bool(matching_fund and nominal[0] is not None and fund_marks[0][1] == nominal[0])
        counters[size]["twoDoltCloses"] += int(all(nominal))
        counters[size]["sameDatedFundClassAndClose"] += int(class_matches)
        counters[size]["ctaClosesCorroborated"] += int(cta_matches)
        counters[size]["publicChartAndNasdaqClosesAgree"] += int(chart is not None)
        counters[size]["datedFundClassWithBothClosesCorroborated"] += int(class_matches and (cta_matches or chart_matches))
        if not (class_matches and (cta_matches or chart_matches)):
            continue
        rows[security] = {"ticker": ticker, "issuerId": position["issuerId"], "size": size,
            "closes": {day: str(value) for day, value in zip(days, nominal)},
            "funds": sorted({fund for fund, _, _ in fund_marks}), "ctaClosesCorroborated": cta_matches,
            "chartClosesCorroborated": chart_matches, **({"chart": chart} if chart_matches else {})}
    quote_inputs = encode(rows)
    return {"schemaVersion": 1, "registrationSha256": registration_sha, "formationSha256": study["formationSha256"],
        "clocks": {key: study[key] for key in ("forecastExit", "executionExit")},
        "sources": {"fundFilings": fund_sources, "exchangeCloses": exchange_sources, "priceArchive": dolt_sources},
        "continuingChartSample": chart_sample_size, "bySize": counters, "quoteInputsCount": len(rows), "quoteInputsSha256": sha256(quote_inputs).hexdigest(),
        "interpretation": "Dated fund marks and close corroboration are quote inputs. Wealth requires a verified entry and continuous actions, including mergers, distributions and cash receipt."}, quote_inputs


def encode(value):
    return (json.dumps(value, indent=2, sort_keys=True) + "\n").encode()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--capture", action="store_true")
    parser.add_argument("--private-quotes", type=Path)
    args = parser.parse_args()
    receipt, quote_inputs = screen(args.archive, args.capture)
    if args.private_quotes:
        args.private_quotes.write_bytes(quote_inputs)
    print(encode(receipt).decode(), end="")
