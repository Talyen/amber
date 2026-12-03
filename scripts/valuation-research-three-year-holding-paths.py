"""Verify ordinary three-year holding paths for the June 2020 mid- and small-cap portfolios."""

import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal
from hashlib import sha256
import json
from pathlib import Path
import re
import runpy


HERE = Path(__file__).parent
QUOTES = runpy.run_path(str(HERE / "valuation-research-three-year-quotes.py"))
NO_CASH = runpy.run_path(str(HERE / "valuation-research-historical-no-cash-filings.py"))
CASH = runpy.run_path(str(HERE / "valuation-research-historical-differential-cash.py"))
CHART, CONTINUING, RESEARCH = (QUOTES[key] for key in ("CHART", "CONTINUING", "RESEARCH"))
NASDAQ = CHART["NASDAQ"]
STUDY = NASDAQ["STUDY"]
TOLERANCE = Decimal("0.00005")
NO_CASH_PATTERNS = NO_CASH["NO_CASH"] + (
    re.compile(r"\b(?:we have|the company has) never (?:declared (?:or|and|nor) )?paid"
               r"(?:, nor do we expect to pay,?)? (?:any |a )?(?:cash )?dividends?\b", re.I),
    re.compile(r"\b(?:we have|the company has) (?:not (?:declared (?:or|and) )?paid|neither declared nor paid)"
               r" (?:any |a )?(?:common stock )?(?:cash )?dividends?"
               r"[^.;]{0,110}\bsince (?:(?:our |its )?formation|(?:the consummation of )?(?:our |its )?initial public offering"
               r"|(?:our |its )common stock (?:first |began )?trad(?:ed|ing))\b", re.I),
)


def explicit_no_cash(raw):
    return NO_CASH["negative_statement"](raw, NO_CASH_PATTERNS)


def market_path(row, chart_raw, cash_raw, mark, window, terminal, dividend_gap=False):
    first, late_mark, last = (window[key] for key in ("first", "terminalMark", "last"))
    if chart_raw is None:
        return "chart-unavailable", None
    chart = json.loads(chart_raw)
    result = CHART["screen"](row, chart, first, late_mark, last)
    if result is None or not (result["entryMatches"] or row["ctaEntry"] and row["doltEntry"]):
        return "independent-entry-missing", None
    chart = json.loads(chart_raw, parse_float=Decimal)["chart"]["result"][0]
    events = chart.get("events", {})
    if result["chartReportsSplit"] or any(first < CHART["session"](event["date"]) <= terminal
        for kind, values in events.items() if kind != "dividends" for event in values.values()):
        return "share-action-or-basis-review", None
    series = chart["indicators"]["quote"][0]
    closes = {CHART["session"](stamp): close for stamp, close, volume in
              zip(chart["timestamp"], series["close"], series["volume"]) if close and close > 0 and volume and volume > 0}
    if any(day not in closes or abs(Decimal(value) - closes[day]) > Decimal("0.0001") for day, value in mark["closes"].items()):
        return "terminal-quote-basis-disagreement", None
    cash_rows = [(CHART["session"](event["date"]), Decimal(event["amount"])) for event in events.get("dividends", {}).values()]
    cash_rows = [(day, amount) for day, amount in cash_rows if first < day <= terminal]
    chart_cash = dict(cash_rows)
    nasdaq_cash = CONTINUING["dividends"](cash_raw, first, terminal)
    original = [event for event in row["cashLeads"] if first < event["ex_date"] <= terminal]
    dolt_cash = {event["ex_date"]: event for event in original}
    if nasdaq_cash is None:
        return "nasdaq-cash-inventory-unusable", None
    if len(cash_rows) != len(chart_cash) or len(original) != len(dolt_cash):
        return "duplicate-cash-dates", None
    gap = dolt_cash.keys() == chart_cash.keys() and nasdaq_cash.keys() < chart_cash.keys()
    if dividend_gap:
        if not gap:
            return "outside-registered-nasdaq-gaps", None
    elif gap:
        return "nasdaq-cash-dates-incomplete", None
    elif dolt_cash.keys() != chart_cash.keys() or chart_cash.keys() != nasdaq_cash.keys():
        return "cash-dates-disagree", None
    if any(amount <= 0 or (day in nasdaq_cash and abs(amount - nasdaq_cash[day]) > TOLERANCE)
           or abs(amount - Decimal(dolt_cash[day]["amount"])) > TOLERANCE for day, amount in chart_cash.items()):
        return "cash-amounts-disagree", None
    for day, event in dolt_cash.items():
        close = CONTINUING["money"](event["close"])
        if close is None or day not in closes or abs(close - closes[day]) > Decimal("0.0001"):
            return "independent-reinvestment-close-missing", None
    if dividend_gap:
        dolt_cash = {day: {**event, "nasdaqDateMissing": day not in nasdaq_cash} for day, event in dolt_cash.items()}
    return "market-path-corroborated", dolt_cash


def run(archive, collect, dividend_gap=False):
    supplement, prior_receipt = None, None
    if dividend_gap:
        supplement, supplement_sha = QUOTES["read"](RESEARCH / f"{STUDY}-three-year-dividend-gap-registration.json")

        def supplement_source(suffix):
            name = f"{STUDY}-three-year-{suffix}.json"
            return QUOTES["read"](RESEARCH / name, supplement["sourceSha256"][name])[0]
        prior_receipt = supplement_source("holding-path-receipt")
        prior_replay = supplement_source("expanded-replay")
        if prior_replay["holdingPathSupplement"]["receiptSha256"] != supplement["sourceSha256"][f"{STUDY}-three-year-holding-path-receipt.json"]:
            raise ValueError("Dividend-gap study requires the original expanded replay")

    registry, registry_sha = QUOTES["read"](RESEARCH / f"{STUDY}-three-year-holding-path-registration.json")

    if supplement and supplement["sourceSha256"][f"{STUDY}-three-year-holding-path-registration.json"] != registry_sha:
        raise ValueError("Dividend-gap study requires the original holding-path registration")

    def receipt(suffix):
        name = f"{STUDY}-{suffix}.json"
        return QUOTES["read"](RESEARCH / name, registry["sourceSha256"][name])[0]

    study, continuing_registration, original, _, positions = NASDAQ["read_study"](archive)
    formation_sha = original["formationSha256"]
    quote_receipt = receipt("three-year-quotes-receipt")
    assert receipt("freeze")["formationSha256"] == quote_receipt["formationSha256"] == formation_sha
    assert receipt("three-year-replay")["formationSha256"] == formation_sha
    fund = receipt("fund-identity")
    assert fund["formationSha256"] == formation_sha
    exceptions = {row["securityId"] for row in fund["formationIssues"]}
    output_dir = archive / "spy-2020q2-three-year-screen"
    quotes, _ = QUOTES["read"](output_dir / "quote-inputs.json", quote_receipt["quoteInputsSha256"])
    window = original["window"]
    first, late_mark, last = (window[key] for key in ("first", "terminalMark", "last"))
    terminal = quote_receipt["clocks"]["executionExit"]["date"]
    assert first < terminal < last and fund["decisionDate"] < first
    chart_receipt, nasdaq_receipt = receipt("chart-coverage"), receipt("continuing-coverage")
    assert chart_receipt["registrationSha256"] == nasdaq_receipt["registrationSha256"] == continuing_registration
    inventory, _ = QUOTES["read"](study / "nasdaq-continuing-sources.json", nasdaq_receipt["sourceSha256"]["nasdaqCollection"])
    nasdaq_pins = {(pin["ticker"], pin["kind"]): pin for pin in inventory["sources"]}
    nasdaq_requests = {symbol: (symbol, kind, url) for symbol, kind, url in NASDAQ["requests"](original, positions)
                       if kind == "dividends"}

    chart_pins, market = [], []
    coverage = {size: Counter() for size in original["sizes"]}
    for row, request in zip(positions, CHART["requests"](positions, first, last)):
        security_id, ticker, size = (row[key] for key in ("securityId", "ticker", "size"))
        pin, chart_raw = NASDAQ["read_record"](study / "public-chart-continuing", *request)
        chart_pins.append(pin)
        if security_id not in quotes or security_id in exceptions:
            continue
        coverage[size]["eligibleWithVerifiedExitAndFormation"] += 1
        cash_pin, cash_raw = NASDAQ["read_record"](study / "nasdaq-continuing", *nasdaq_requests[ticker])
        assert cash_pin == nasdaq_pins[ticker, "dividends"]
        mark = quotes[security_id]
        assert (mark["ticker"], mark["issuerId"], mark["size"]) == (ticker, row["issuerId"], size)
        if dividend_gap:
            prior_status, _ = market_path(row, chart_raw, cash_raw, mark, window, terminal)
            if prior_status != "nasdaq-cash-dates-incomplete":
                continue
            coverage[size]["registeredNasdaqGaps"] += 1
        disposition, cash = market_path(row, chart_raw, cash_raw, mark, window, terminal, dividend_gap)
        coverage[size][disposition] += 1
        if cash is not None:
            market.append((row, pin["sha256"], cash_pin["sha256"], cash))
    chart_inventory = sha256(json.dumps(chart_pins, sort_keys=True).encode()).hexdigest()
    assert chart_inventory == chart_receipt["sourceInventorySha256"]

    if prior_receipt:
        for size, counts in coverage.items():
            if counts["registeredNasdaqGaps"] != prior_receipt["bySize"][size]["nasdaq-cash-dates-incomplete"]:
                raise ValueError("Dividend-gap population changed")
    source_dir = output_dir / ("three-year-sec-dividend-gaps" if dividend_gap else "three-year-sec-holding-review")
    if collect:
        source_dir.mkdir(exist_ok=True)
    reader = NO_CASH["FILINGS"]["Sources"](source_dir, "collect" if collect else "replay")

    def issuer_path(target):
        row, chart_sha, cash_sha, cash = target
        issuer = row["issuerId"]
        if cash:
            facts = reader.read("companyfacts-" + issuer, f"{CASH['SEC']}/api/xbrl/companyfacts/CIK{issuer}.json")
            amounts = {day: Decimal(event["amount"]) for day, event in cash.items()}
            filed = CASH["DIVIDENDS"]["issuer_periods"](
                facts, issuer, amounts, first, terminal, strict_first_filing=dividend_gap) if facts else {}
            if filed.keys() != cash.keys():
                return "issuer-cash-evidence-incomplete", None
            if not CASH["action_review"](reader, issuer, first, terminal):
                return "issuer-action-evidence-incomplete", None
            dividends = [{"date": day, "amount": float(Decimal(cash[day]["amount"])),
                          "close": float(Decimal(cash[day]["close"])), "accession": filed[day]["accession"],
                          **({"nasdaqDateMissing": cash[day]["nasdaqDateMissing"], "issuerPeriod": filed[day]} if dividend_gap else {})}
                         for day in sorted(cash)]
            report = None
        else:
            statement = NO_CASH["inspect_no_cash"](row, reader, first, terminal, explicit_no_cash)
            if statement["status"] != "issuer-confirms-no-cash":
                return statement["status"], None
            if statement["potentialStockActionFilingCount"] or statement["missingSubmissionsShards"]:
                return "issuer-action-evidence-incomplete", None
            dividends, report = [], statement["source"]
        return "verified-cash-path" if cash else "verified-no-cash-path", {
            **{key: row[key] for key in ("securityId", "ticker", "issuerId", "size")},
            "entryClose": float(Decimal(row["closes"][first])), "dividends": dividends, "issuerNoCashSource": report,
            "chartSha256": chart_sha, "nasdaqCashSha256": cash_sha,
        }

    paths = []
    with ThreadPoolExecutor(max_workers=3) as pool:
        for target, (status, path) in zip(market, pool.map(issuer_path, market)):
            coverage[target[0]["size"]][status] += 1
            if path is not None:
                paths.append(path)
    if supplement:
        registry_sha = supplement_sha
    sources = QUOTES["encode"](reader.receipts)
    evidence = QUOTES["encode"]({"registrationSha256": registry_sha, "formationSha256": formation_sha,
                                "entry": first, "exit": terminal, "paths": paths})
    report = {"schemaVersion": 1, "registrationSha256": registry_sha, "formationSha256": formation_sha,
              "entry": first, "exit": terminal, "pathsSha256": sha256(evidence).hexdigest(),
              "issuerSourceInventorySha256": sha256(sources).hexdigest(), "bySize": coverage,
              "paths": len(paths), "dividends": sum(len(path["dividends"]) for path in paths),
              "issuerSourceFailures": dict(Counter(pin["failure"] for pin in reader.receipts.values() if "failure" in pin))}
    if dividend_gap:
        report["omittedNasdaqDatesCorroborated"] = dict(Counter(
            item["issuerPeriod"]["tag"] for path in paths for item in path["dividends"] if item["nasdaqDateMissing"]))
    return report, evidence


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--capture", action="store_true")
    parser.add_argument("--paths-output", type=Path)
    parser.add_argument("--dividend-gaps", action="store_true")
    args = parser.parse_args()
    report, payload = run(args.archive, args.capture, args.dividend_gaps)
    if args.paths_output:
        args.paths_output.write_bytes(payload)
    print(QUOTES["encode"](report).decode(), end="")
