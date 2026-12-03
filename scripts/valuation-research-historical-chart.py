"""Check public chart history against the frozen continuing-position prices and cash leads."""

import argparse
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from hashlib import sha256
import json
from math import fsum, isfinite
from pathlib import Path
import runpy
from urllib.parse import quote, urlencode
from zoneinfo import ZoneInfo


NASDAQ = runpy.run_path(str(Path(__file__).with_name("valuation-research-historical-nasdaq.py")))
NEW_YORK = ZoneInfo("America/New_York")


def requests(positions, first, last):
    def epoch(session):
        return int(datetime.fromisoformat(str(session)).replace(tzinfo=timezone.utc).timestamp())

    query = urlencode({"period1": epoch(first), "period2": epoch(date.fromisoformat(last) + timedelta(days=1)),
                       "interval": "1d", "events": "div,splits,capitalGains"})
    for row in positions:
        ticker = row["ticker"]
        symbol = quote(ticker.replace(".", "-"), safe="")
        yield ticker, "chart", f"https://query1.finance.yahoo.com/v8/finance/chart/{symbol}?{query}"


def session(seconds):
    return datetime.fromtimestamp(seconds, NEW_YORK).date().isoformat()


def matches(value, reference):
    return isinstance(value, (int, float)) and isfinite(value) and abs(value - float(reference)) <= 0.0001


def screen(row, data, first, mark, last):
    response = data.get("chart", {})
    results = response.get("result")
    if response.get("error") or not results or len(results) != 1:
        return None
    chart = results[0]
    info = chart["meta"]
    if (info.get("symbol") != row["ticker"].replace(".", "-") or info.get("currency") != "USD"
            or info.get("instrumentType") != "EQUITY" or info.get("exchangeTimezoneName") != "America/New_York"
            or info.get("exchangeName") not in {"NYQ", "NMS", "NGM", "NCM", "ASE", "PCX", "BTS"}):
        return None
    quotes = chart["indicators"]["quote"][0]
    timestamps, closes, volumes = chart["timestamp"], quotes["close"], quotes["volume"]
    if len(timestamps) != len(closes) or len(timestamps) != len(volumes):
        return None
    prices = {}
    for timestamp, close, volume in zip(timestamps, closes, volumes):
        day = session(timestamp)
        if day in prices:
            raise ValueError(f"Duplicate chart session for {row['ticker']}")
        if first <= day <= last and close is not None and close > 0 and volume is not None and volume > 0:
            prices[day] = close
    events = chart.get("events", {})
    cash_rows = [(session(event["date"]), event["amount"]) for event in events.get("dividends", {}).values()]
    cash_rows = [(day, amount) for day, amount in cash_rows if first < day <= last]
    cash = dict(cash_rows)
    original_cash = {event["ex_date"]: event for event in row["cashLeads"]}
    cash_matches = (len(cash) == len(cash_rows) and len(original_cash) == len(row["cashLeads"])
                    and cash.keys() == original_cash.keys()
                    and all(matches(amount, original_cash[day]["amount"]) for day, amount in cash.items()))
    return {
        "entryMatches": matches(prices.get(first), row["closes"][first]),
        "exitAndTerminalMatch": all(matches(prices.get(day), row["closes"][day]) for day in (mark, last)),
        "cashInventoryMatches": cash_matches,
        "allCashClosesMatch": bool(original_cash) and cash_matches and all(
            event["close"] and matches(prices.get(day), event["close"]) for day, event in original_cash.items()),
        "chartReportsSplit": bool(events.get("splits")),
    }


def dividend_review_weights(formation, sizes, candidates):
    portfolios = formation["portfolios"]
    result = {}
    for size in sizes:
        prefix = f"neutral-{size}"
        base = {row["securityId"]: row["weight"] for row in portfolios[f"{prefix}-normalized-cash-yield"]["intended"]}
        for strategy in ("fair-value-gap", "shareholder-irr"):
            reference = {row["securityId"]: row["weight"] for row in portfolios[f"{prefix}-{strategy}"]["intended"]}
            differences = [base.get(security_id, 0) - reference.get(security_id, 0) for security_id in sorted(candidates)]
            result[f"{prefix}-cash-yield-versus-{strategy}"] = {
                "cashYieldDifferentialWeight": fsum(weight for weight in differences if weight > 0),
                "referenceDifferentialWeight": fsum(-weight for weight in differences if weight < 0),
            }
    return result


def run(archive, collect, no_cash_output=None):
    study, registration, registry, _, positions = NASDAQ["read_study"](archive)
    window = registry["window"]
    first, mark, last = (window[key] for key in ("first", "terminalMark", "last"))
    prior_receipt = json.loads((NASDAQ["RESEARCH"] / (NASDAQ["STUDY"] + "-continuing-coverage.json")).read_bytes())
    prior_bytes = (study / "continuing-position-evidence.json").read_bytes()
    prior_sha = sha256(prior_bytes).hexdigest()
    if prior_sha != prior_receipt["sourceSha256"]["privatePositionEvidence"] or registration != prior_receipt["registrationSha256"]:
        raise ValueError("The chart check requires the original Nasdaq corroboration receipt")
    prior = {row["securityId"]: row for row in json.loads(prior_bytes)["rows"]}
    cash_filings = {}
    if no_cash_output is not None:
        sec_bytes = (study / "sec-no-cash-receipt.json").read_bytes()
        sec_sha = sha256(sec_bytes).hexdigest()
        if sec_sha != prior_receipt["sourceSha256"]["secNoCashFilings"]:
            raise ValueError("The no-cash comparison requires the original SEC filing receipt")
        cash_filings = {row["securityId"]: row for row in json.loads(sec_bytes)["rows"]}
    source_requests = list(requests(positions, first, last))
    directory = study / "public-chart-continuing"
    if collect:
        NASDAQ["collect_sources"](directory, source_requests,
                                  {"User-Agent": "Mozilla/5.0", "Accept": "application/json"}, interval=0.5)
    coverage = {size: Counter() for size in registry["sizes"]}
    sources = []
    additional_no_cash = []
    dividend_review = set()
    for row, request in zip(positions, source_requests):
        pin, raw = NASDAQ["read_record"](directory, *request)
        sources.append(pin)
        counts = coverage[row["size"]]
        counts["securities"] += 1
        counts[pin["availability"]] += 1
        if raw is None:
            continue
        chart = json.loads(raw)
        result = screen(row, chart, first, mark, last)
        if result is None:
            counts["noUsableChart"] += 1
            continue
        counts.update(key for key, passed in result.items() if passed)
        if result["entryMatches"] and not row["ctaEntry"]:
            counts["entryMatchesWithoutCta"] += 1
        nasdaq = prior[row["securityId"]]
        comparable_closes = result["entryMatches"] and result["exitAndTerminalMatch"] and nasdaq["nominalEndpointMatch"]
        if result["entryMatches"] and result["exitAndTerminalMatch"] and result["allCashClosesMatch"]:
            counts["allPriceAndCashLeadsMatch"] += 1
            if nasdaq["nominalEndpointMatch"] and nasdaq["bothCashInventoriesAgree"] and not result["chartReportsSplit"]:
                counts["allPriceAndCashLeadsMatchWithNasdaqCashAndNoChartSplit"] += 1
                dividend_review.add(row["securityId"])
        filing = cash_filings.get(row["securityId"])
        if (filing and nasdaq["status"] == "entry-lacks-independent-price" and comparable_closes
                and not row["cashLeads"] and result["cashInventoryMatches"] and nasdaq["bothCashInventoriesAgree"]
                and not any(chart["chart"]["result"][0].get("events", {}).values())
                and filing["status"] == "issuer-confirms-no-cash" and not filing["potentialStockActionFilingCount"]
                and not filing["missingSubmissionsShards"]):
            additional_no_cash.append({**{key: row[key] for key in ("securityId", "issuerId", "ticker", "size")},
                                       "status": "corroborated-no-cash-continuation", "independentlyMatchedEntry": True,
                                       "nominalEndpointMatch": True, "bothCashInventoriesAgree": True, "cashEventsInDolt": 0,
                                       "filingSource": filing["source"], "chartSourceSha256": pin["sha256"],
                                       "entryClose": float(row["closes"][first]), "exitClose": float(row["closes"][last])})
    pins = {"formationSha256": registry["formationSha256"], "registrationSha256": registration,
            "window": window, "nasdaqCorroborationSha256": prior_sha,
            "sourceInventorySha256": sha256(json.dumps(sources, sort_keys=True).encode()).hexdigest()}
    if no_cash_output is None:
        return {"schemaVersion": 1, "scope": "price and cash corroboration leads for frozen continuing positions",
                **pins, "coverage": {size: dict(sorted(counts.items())) for size, counts in coverage.items()}}
    formation_bytes = (study / "formation.json").read_bytes()
    if sha256(formation_bytes).hexdigest() != registry["formationSha256"]:
        raise ValueError("The dividend review requires the original frozen portfolio weights")
    review_weights = dividend_review_weights(json.loads(formation_bytes), registry["sizes"], dividend_review)
    evidence = json.dumps({"schemaVersion": 1, **pins, "secNoCashFilingsSha256": sec_sha, "rows": additional_no_cash},
                          indent=2).encode() + b"\n"
    with no_cash_output.open("xb") as stream:
        stream.write(evidence)
    return {"schemaVersion": 1, **pins, "scope": "additional no-cash positions with original issuer evidence and corroborated entry closes",
            "secNoCashFilingsSha256": sec_sha, "evidenceSha256": sha256(evidence).hexdigest(),
            "additionalBySize": {size: sum(row["size"] == size for row in additional_no_cash) for size in registry["sizes"]},
            "dividendReviewDifferentialWeights": review_weights}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--collect", action="store_true")
    parser.add_argument("--no-cash-output", type=Path)
    args = parser.parse_args()
    print(json.dumps(run(args.archive, args.collect, args.no_cash_output), indent=2))
