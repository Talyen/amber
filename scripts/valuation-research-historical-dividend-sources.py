"""Cross-check positive historical cash schedules against Digrin and original issuer facts."""

import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal
from hashlib import sha256
import json
from pathlib import Path
import re
import runpy
from urllib.parse import quote


HERE = Path(__file__).parent
PILOT_DIVIDENDS = runpy.run_path(str(HERE / "valuation-research-pilot-dividends.py"))
TABLE = runpy.run_path(str(HERE / "valuation-research-pilot-child-cash.py"))["table"]
HISTORICAL = runpy.run_path(str(HERE / "valuation-research-historical-nasdaq.py"))
FILINGS = runpy.run_path(str(HERE / "valuation-research-public-dividend-filings.py"))
DIGRIN = "https://www.digrin.com/stocks/detail/"
SEC = "https://data.sec.gov/api/xbrl/companyfacts/"
USD = re.compile(r"^(\d+(?:,\d{3})*(?:\.\d+)?) USD(?: \([^)]+\))?$")


def usd(value):
    match = USD.fullmatch(value)
    return Decimal(match[1].replace(",", "")) if match else None


def market_history(raw, ticker, first, last):
    if not raw or not re.search(r"\(" + re.escape(ticker) + r"\)\s+Dividends", raw.decode("utf8", errors="replace")):
        return None
    result = {}
    for cells in TABLE(raw):
        if len(cells) != 5:
            continue
        ex_date = cells[0]
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", ex_date) or not first < ex_date <= last:
            continue
        amount = usd(cells[2])
        if ex_date in result or amount is None or amount <= 0:
            return None
        result[ex_date] = (amount, usd(cells[4]))
    return result


def summarize(archive, mode):
    study, registration, policy, _, targets = HISTORICAL["read_study"](archive)
    directory = study / "secondary-cash"
    directory.mkdir(exist_ok=True)
    market = FILINGS["Sources"](directory, mode)
    primary = FILINGS["Sources"](directory, mode)
    first, last = policy["window"]["first"], policy["window"]["last"]
    candidates = [row for row in targets if row["ctaEntry"] and row["archivedDividendLead"]]

    def reconcile(row):
        symbol, issuer = row["ticker"], row["issuerId"]
        market_raw = market.read("distribution-" + symbol, DIGRIN + quote(symbol, safe="") + "/")
        posted = market_history(market_raw, symbol, first, last)
        leads = {item["ex_date"]: item for item in row["cashLeads"]}
        details = {key: row[key] for key in ("ticker", "size", "securityId", "issuerId")}
        details["dolthubCashEvents"] = len(leads)
        if posted is None:
            return {**details, "status": "secondary-market-cash-unavailable"}
        details["secondaryCashEvents"] = len(posted)
        if len(leads) != len(row["cashLeads"]) or posted.keys() != leads.keys():
            return {**details, "status": "cash-dates-differ"}
        if any(abs(Decimal(leads[date]["amount"]) - amount) > Decimal("0.00005") for date, (amount, _) in posted.items()):
            return {**details, "status": "cash-amounts-differ"}
        details["matchedReinvestmentCloses"] = sum(close is not None and leads[date]["close"] is not None and
                                                   abs(Decimal(leads[date]["close"]) - close) <= Decimal("0.0001")
                                                   for date, (_, close) in posted.items())
        issuer_raw = primary.read("companyfacts-" + issuer, SEC + f"CIK{issuer}.json")
        confirmed = PILOT_DIVIDENDS["issuer_periods"](issuer_raw, issuer, {date: amount for date, (amount, _) in posted.items()},
                                                       first, last) if issuer_raw else {}
        details["cashEventAmountsInIssuerFilings"] = len(confirmed)
        if details["matchedReinvestmentCloses"] != len(posted):
            status = "reinvestment-closes-unreconciled"
        elif len(confirmed) != len(posted):
            status = "market-agreement-issuer-reconciliation-incomplete"
        else:
            status = "all-cash-amounts-and-closes-corroborated"
        return {**details, "status": status}

    with ThreadPoolExecutor(max_workers=3) as pool:
        rows = list(pool.map(reconcile, candidates))
    details = {"schemaVersion": 1, "formationSha256": policy["formationSha256"], "registrationSha256": registration,
               "sources": {**market.receipts, **primary.receipts}, "rows": rows}
    data = (json.dumps(details, indent=2, sort_keys=True) + "\n").encode()
    market_availability = Counter(source.get("failure", "archived").replace("sec-access-limit", "provider-access-limit")
                                  for source in market.receipts.values())
    report = {"schemaVersion": 1, "formationSha256": policy["formationSha256"], "registrationSha256": registration,
              "privateDetailsSha256": sha256(data).hexdigest(), "window": policy["window"],
              "secondarySourceAvailability": dict(sorted(market_availability.items())), "coverage": {}}
    for size in policy["sizes"]:
        selected = [row for row in rows if row["size"] == size]
        report["coverage"][size] = {"requested": len(selected), "statuses": dict(sorted(Counter(row["status"] for row in selected).items()))}
    return report, data


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--mode", choices=("collect", "replay"), required=True)
    parser.add_argument("--positions-output", type=Path)
    args = parser.parse_args()
    report, data = summarize(args.archive, args.mode)
    if args.positions_output is not None:
        with args.positions_output.open("xb") as stream:
            stream.write(data)
    print(json.dumps(report, sort_keys=True, indent=2))
