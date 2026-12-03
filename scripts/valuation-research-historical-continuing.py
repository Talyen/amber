"""Reconcile continuing positions against public prices, distributions and issuer filings."""

import argparse
from collections import Counter
from datetime import datetime
from decimal import Decimal, InvalidOperation
from hashlib import sha256
import json
from pathlib import Path
import runpy


HISTORICAL = runpy.run_path(str(Path(__file__).with_name("valuation-research-historical-nasdaq.py")))
RESEARCH, STUDY = HISTORICAL["RESEARCH"], HISTORICAL["STUDY"]


def day(value):
    return datetime.strptime(value, "%m/%d/%Y").date().isoformat()


def money(value):
    try:
        parsed = Decimal((value or "").replace("$", "").replace(",", "").strip())
        return parsed if parsed.is_finite() and parsed > 0 else None
    except InvalidOperation:
        return None


def payload(raw):
    if raw is None:
        return None
    response = json.loads(raw)
    return response.get("data") if response.get("status", {}).get("rCode") == 200 else None


def trading_history(raw, ticker, sessions):
    data = payload(raw)
    trades = (data.get("tradesTable") or {}).get("rows") if data else None
    if not trades or data["symbol"] != ticker or len(trades) != int(data["totalRecords"]):
        return None
    prices = {}
    for row in trades:
        session, price = day(row["date"]), money(row["close"])
        if session in prices or price is None or money(row["volume"]) is None:
            return None
        prices[session] = price
    trading = sorted(prices)
    if trading != sessions[-len(trading):]:
        return None
    return prices


def dividends(raw, first, end):
    data = payload(raw)
    archive = data.get("dividends") if data is not None else None
    if archive is None or "rows" not in archive:
        return None
    cash = {}
    for row in archive["rows"] or []:
        try:
            session = day(row["exOrEffDate"])
        except ValueError:
            return None
        if not first < session <= end:
            continue
        amount = money(row["amount"])
        if not amount or row["type"] != "Cash" or row["currency"] != "USD" or session in cash:
            return None
        cash[session] = amount
    return cash


def close_enough(left, right, threshold):
    return left is not None and right is not None and abs(left - right) <= threshold


def reconcile(row, prices, reported_cash, issuer, window, sessions):
    first, mark, last = (window[key] for key in ("first", "terminalMark", "last"))
    original = {date: Decimal(value) for date, value in row["closes"].items()}
    dates = set(sessions)
    provider_cash = {}
    malformed_cash = False
    for lead in row["cashLeads"]:
        session = lead["ex_date"]
        if session in provider_cash or session not in dates or money(lead["amount"]) is None:
            malformed_cash = True
        provider_cash[session] = {"amount": money(lead["amount"]), "close": money(lead["close"])}
    outcome = {"ticker": row["ticker"], "securityId": row["securityId"], "issuerId": row["issuerId"], "size": row["size"],
               "historySessions": len(prices or {}), "missingLeadingSessions": len(sessions) - len(prices or {}),
               "independentlyMatchedEntry": row["ctaEntry"] and row["doltEntry"],
               "nominalEndpointMatch": prices is not None and all(
                   close_enough(prices.get(session), original.get(session), Decimal("0.0001")) for session in (mark, last)),
               "cashEventsInDolt": len(provider_cash), "cashEventsInNasdaq": len(reported_cash) if reported_cash is not None else None,
               "bothCashInventoriesAgree": reported_cash is not None and not malformed_cash and
               reported_cash.keys() == provider_cash.keys() and all(
                   close_enough(event["amount"], reported_cash[date], Decimal("0.00005")) for date, event in provider_cash.items()),
               "cashClosesIndependentlyMatched": 0, "status": "provider-history-incomplete"}
    if not prices:
        return outcome
    outcome["independentlyMatchedEntry"] |= close_enough(prices.get(first), original.get(first), Decimal("0.0001"))
    if not outcome["nominalEndpointMatch"]:
        outcome["status"] = "nominal-price-basis-differs"
    elif not outcome["independentlyMatchedEntry"]:
        outcome["status"] = "entry-lacks-independent-price"
    elif not outcome["bothCashInventoriesAgree"]:
        outcome["status"] = "cash-inventories-differ-or-unavailable"
    elif provider_cash:
        matched = sum(close_enough(prices.get(date), event["close"], Decimal("0.0001")) for date, event in provider_cash.items())
        outcome["cashClosesIndependentlyMatched"] = matched
        outcome["status"] = "cash-source-agreement" if matched == len(provider_cash) else "cash-reinvestment-prices-incomplete"
    elif not issuer or issuer["status"] != "issuer-confirms-no-cash":
        outcome["status"] = "no-explicit-issuer-cash-policy"
    elif issuer["potentialStockActionFilingCount"] or issuer["missingSubmissionsShards"]:
        outcome["status"] = "issuer-stock-action-review"
    else:
        outcome["status"] = "corroborated-no-cash-continuation"
        outcome["filingSource"] = issuer["source"]
        outcome["entryClose"], outcome["exitClose"] = float(original[first]), float(original[last])
    return outcome


def summarize(archive):
    study, registration, registry, _, positions = HISTORICAL["read_study"](archive)
    benchmarks = json.loads((RESEARCH / (STUDY + "-benchmarks.json")).read_bytes())["benchmarks"]
    witness = next(row for row in benchmarks if row["ticker"] == "MDY")
    benchmark_dir = archive / "prospective-benchmark-long-rehearsal"
    frozen = (benchmark_dir / "MDY-benchmark-inputs.json").read_bytes()
    if sha256(frozen).hexdigest() != witness["benchmarkInputsSha256"]:
        raise ValueError("The registered exchange session evidence changed")
    window = registry["window"]
    first, last = window["first"], window["last"]
    sessions = [row["session"] for row in json.loads(frozen)["closes"] if first <= row["session"] <= last]
    if (sessions[0], sessions[-1], len(sessions)) != (first, last, witness["holdingPeriod"]["sessions"]):
        raise ValueError("The calendar and the frozen holding-period bench differ")
    sources_file = study / "nasdaq-continuing-sources.json"
    source_bytes = sources_file.read_bytes()
    collection = json.loads(source_bytes)
    source_pins = {(pin["ticker"], pin["kind"]): pin for pin in collection["sources"]}
    if collection["registrationSha256"] != registration or len(source_pins) != 2 * len(positions):
        raise ValueError("The public Nasdaq delivery does not match the registered source requests")
    filings_bytes = (study / "sec-no-cash-receipt.json").read_bytes()
    filings = json.loads(filings_bytes)
    if filings["registrationSha256"] != registration:
        raise ValueError("The SEC filing replay does not match the registered issuer population")
    no_cash = {row["securityId"]: row for row in filings["rows"]}
    directory = study / "nasdaq-continuing"
    sources = {}
    for ticker, kind, url in HISTORICAL["requests"](registry, positions):
        pin, raw = HISTORICAL["read_record"](directory, ticker, kind, url)
        if pin != source_pins[ticker, kind]:
            raise ValueError(f"Nasdaq source receipt changed: {ticker} {kind}")
        sources[ticker, kind] = raw
    outcomes = []
    for position in positions:
        ticker = position["ticker"]
        prices = trading_history(sources[ticker, "historical"], ticker, sessions)
        cash = dividends(sources[ticker, "dividends"], first, last)
        outcomes.append(reconcile(position, prices, cash, no_cash.get(position["securityId"]), window, sessions))
    coverage = {}
    for size in registry["sizes"]:
        rows = [row for row in outcomes if row["size"] == size]
        coverage[size] = {"requested": len(rows), "reviewedStatuses": dict(sorted(Counter(row["status"] for row in rows).items())),
                          "nominalEndpointMatches": sum(row["nominalEndpointMatch"] for row in rows),
                          "matchedCashInventories": sum(row["bothCashInventoriesAgree"] for row in rows),
                          "earliestAvailableNasdaqHistory": sessions[-max(row["historySessions"] for row in rows)]
                          if any(row["historySessions"] for row in rows) else None}
    details = {"schemaVersion": 1, "formationSha256": registry["formationSha256"], "registrationSha256": registration,
               "window": window, "rows": outcomes}
    evidence = (json.dumps(details, indent=2, sort_keys=True) + "\n").encode()
    receipt = {"schemaVersion": 1, "scope": "continuing-position public corroboration",
               "formationSha256": registry["formationSha256"], "registrationSha256": registration, "sourceSha256": {
                   "nasdaqCollection": sha256(source_bytes).hexdigest(), "secNoCashFilings": sha256(filings_bytes).hexdigest(),
                   "privatePositionEvidence": sha256(evidence).hexdigest(),
               }, "window": window, "registeredSessions": len(sessions), "coverage": coverage}
    return receipt, evidence


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--positions-output", type=Path)
    args = parser.parse_args()
    receipt, evidence = summarize(args.archive)
    if args.positions_output is not None:
        with args.positions_output.open("xb") as stream:
            stream.write(evidence)
    print(json.dumps(receipt, indent=2, sort_keys=True))
