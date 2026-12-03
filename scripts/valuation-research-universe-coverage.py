"""Find large U.S.-listed operating-company leads missing from a dated valuation book."""

import argparse
from collections import defaultdict
import csv
from datetime import date, datetime
import gzip
import io
import json
from pathlib import Path
import runpy

HERE = Path(__file__).resolve().parent
CURRENT = runpy.run_path(str(HERE / "valuation-research-current-stock-screen.py"))
READ, HASH = (CURRENT[key] for key in ("READ", "HASH"))
ECON = CURRENT["ECONOMICS"]


def symbol(ticker):
    return ticker.strip().upper().replace(".", "-").replace(" ", "-")


def fund_equities(path, expected_day):
    rows = list(csv.reader(io.StringIO(path.read_text(encoding="utf-8-sig"))))
    assert rows[1][0] == "Fund Holdings as of"
    day = datetime.strptime(rows[1][1], "%b %d, %Y").date().isoformat()
    assert day == expected_day, f"{path.name} is dated {day}, expected {expected_day}"
    header = next(index for index, row in enumerate(rows) if row and row[0] == "Ticker")
    records = [dict(zip(rows[header], row)) for row in rows[header + 1:] if len(row) == len(rows[header])]
    equities = [{"ticker": symbol(row["Ticker"]), "name": row["Name"], "exchange": row["Exchange"],
                 "fundValue": float(row["Market Value"].replace(",", "")), "fundPrice": float(row["Price"].replace(",", ""))}
                for row in records if row["Asset Class"] == "Equity" and row["Market Currency"] == "USD"]
    assert equities and sum(row["fundValue"] for row in equities) > 0
    return equities


def leads(snapshot_file, sponsor_file, listings_file, fund_files, minimum_weight):
    snapshot = READ(snapshot_file)
    day, sponsor = CURRENT["sponsor_holdings"](sponsor_file)
    assert day == snapshot["formation"]
    sponsor_tickers = {symbol(row["shareTicker"]) for row in sponsor.values() if row["fundShares"] > 0}
    screened = {int(row["issuerId"]) for key in ("companies", "withheld") for row in snapshot[key]}
    directory = READ(listings_file)
    assert directory["fields"] == ["cik", "name", "ticker", "exchange"]
    ticker_ids = defaultdict(set)
    for cik, _, ticker, exchange in directory["data"]:
        if exchange in ("NYSE", "Nasdaq", "NYSE American", "Cboe"):
            ticker_ids[symbol(ticker)].add(int(cik))
    sponsor_issuers = {cik for ticker in sponsor_tickers for cik in ticker_ids[ticker] if len(ticker_ids[ticker]) == 1}
    fund_counts, uncovered = {}, defaultdict(dict)
    for fund, file in fund_files.items():
        rows = fund_equities(file, day)
        fund_counts[fund] = len(rows)
        total = sum(row["fundValue"] for row in rows)
        positions = defaultdict(list)
        for row in rows:
            ticker = row["ticker"]
            ids = ticker_ids[ticker]
            cik = next(iter(ids)) if len(ids) == 1 else None
            if cik not in screened:
                positions[(cik, "" if cik else ticker)].append(row)
        for identity, classes in positions.items():
            uncovered[identity][fund] = {"equityWeight": sum(row["fundValue"] for row in classes) / total, "classes": classes}
    ranked = []
    for (cik, ticker), funds in uncovered.items():
        largest_weight = max(position["equityWeight"] for position in funds.values())
        if largest_weight < minimum_weight:
            continue
        if not ticker:
            ticker = max((row for account in funds.values() for row in account["classes"]), key=lambda row: row["fundValue"])["ticker"]
        ranked.append({"ticker": ticker, "cik": cik, "inSpy": cik in sponsor_issuers or ticker in sponsor_tickers,
                       "maxEquityWeight": largest_weight, "funds": funds})
    pins = {"snapshot.json": snapshot_file, "spy.xlsx": sponsor_file, "sec-exchange.json": listings_file} | {
        f"{fund}.csv": file for fund, file in fund_files.items()}
    return {"formation": day, "fundEquityCounts": fund_counts, "sourceSha256": {name: HASH(path.read_bytes()) for name, path in pins.items()},
            "minimumFundEquityWeight": minimum_weight, "discoveryLeads": sorted(ranked, key=lambda row: (-row["maxEquityWeight"], row["ticker"]))}


def finance_status(row, cached, cutoff, max_age, health_rules):
    ticker, cik = row["ticker"], row["cik"]
    if cik is None:
        return {"status": "listing-not-reconciled"}
    def source(kind):
        path = cached / kind / f"{cik:010}.json.gz"
        if not path.exists():
            return None, None
        raw = gzip.decompress(path.read_bytes())
        document = json.loads(raw)
        assert int(document["cik"]) == cik
        original = document.get("originalSourceSha256")
        return document, original or HASH(raw)

    catalog, catalog_sha = source("catalogs")
    if catalog is None:
        return {"status": "filing-catalog-unavailable"}
    filing = CURRENT["filing_catalog"](catalog, cutoff)
    evidence = {"filing": filing, "rawSourceSha256": {"catalog": catalog_sha}}
    if not filing:
        return evidence | {"status": "comparable-periodic-filing-unavailable"}
    day = cutoff.astimezone(CURRENT["ZONE"]).date().isoformat()
    if (date.fromisoformat(day) - date.fromisoformat(filing["periodEnd"])).days > max_age:
        return evidence | {"status": "periodic-filing-not-current"}
    company_facts, facts_sha = source("facts")
    if company_facts is None:
        return evidence | {"status": "company-facts-unavailable"}
    evidence["rawSourceSha256"]["companyFacts"] = facts_sha
    facts = company_facts["facts"].get("us-gaap", {})
    periods, shares, net, exposure = CURRENT["filing_inputs"](facts, filing, day)
    evidence["routeInput"] = {"sic": int(catalog.get("sic") or 0), "businessFacts": exposure}
    if not periods or net is None:
        return evidence | {"status": "comparable-filing-incomplete"}
    active, prior = (periods[key] for key in ("current", "prior"))
    evidence |= {"operatingIncomeUsd": active["operatingIncome"], "netIncomeUsd": net, "operatingPeriodEnd": active["end"],
                 "salesGrowth": (active["revenue"] / active["days"]) / (prior["revenue"] / prior["days"]) - 1}
    marks = {fund: holding["fundPrice"] for fund, position in row["funds"].items() for holding in position["classes"]
             if holding["ticker"] == ticker}
    evidence["fundPricesUsdPerShare"] = marks
    if shares and len(set(marks.values())) == 1:
        evidence["dilutedShareCapProxyUsd"] = next(iter(marks.values())) * shares["current"]
    if net <= 0 or active["operatingIncome"] <= 0:
        return evidence | {"status": "period-not-profitable"}
    if evidence["salesGrowth"] <= 0:
        return evidence | {"status": "no-positive-comparable-revenue-growth"}
    if not shares:
        return evidence | {"status": "comparable-share-evidence-incomplete"}
    annual = ECON["annual_history"](facts, day, health_rules["researchLifeYears"] + 3, verified_debt=True)
    balance = ECON["verified_balance"](facts, filing | {"end": filing["periodEnd"]})
    operating = ECON["operating_economics"](annual, health_rules)
    economics = operating | {"latestBalance": balance} if operating is not None and balance is not None else None
    health = CURRENT["balance_sheet_health"]({"annualRecords": annual, "filing": filing, "operatingEconomics": economics}, facts, health_rules)
    return evidence | {"health": health, "status": "needs-qualified-price" if health["pass"] else "balance-sheet-health-unconfirmed"}


def price_lead(row, chart_folder, day):
    ticker, evidence = row["ticker"], row["filingScreen"]
    path = chart_folder / f"{ticker}.json"
    if not path.is_file():
        return {"status": "daily-price-unavailable"}
    raw = path.read_bytes()
    proof = {"sourceSha256": HASH(raw)}
    charts = json.loads(raw)["chart"]["result"]
    if not charts:
        return proof | {"status": "daily-price-unavailable"}
    chart, = charts
    if chart["meta"]["symbol"] != ticker or chart["meta"]["currency"] != "USD":
        return proof | {"status": "daily-price-identity-conflict"}

    def session(stamp):
        return datetime.fromtimestamp(stamp, CURRENT["ZONE"]).date().isoformat()

    marks = dict(zip(map(session, chart["timestamp"]), chart["indicators"]["quote"][0]["close"], strict=True))
    if not marks.get(day) or marks[day] <= 0:
        return proof | {"status": "same-session-price-unavailable"}
    price = round(marks[day], 2)
    proof["dailyCloseUsd"] = price
    if min(marks) > evidence["operatingPeriodEnd"] or any(
        evidence["operatingPeriodEnd"] < session(item["date"]) <= day
        for event, items in chart.get("events", {}).items() if event != "dividends" for item in items.values()
    ):
        return proof | {"status": "filed-share-basis-needs-reconciliation"}
    sponsor_prices = evidence["fundPricesUsdPerShare"].values()
    matched = sponsor_prices and all(abs(price - mark) <= 0.02 for mark in sponsor_prices)
    return proof | {"status": "daily-and-fund-price-match" if matched else "daily-and-fund-price-conflict"}


def compact_sources(report, source, destination):
    cutoff = datetime.fromisoformat(report["cutoff"])
    day = report["formation"]
    annual_tags = {tag for family in ("FLOW", "STOCK", "VERIFIED_DEBT_TAGS") for tags in ECON[family].values() for tag in tags}
    quarterly_tags = set(CURRENT["REVENUE"] + CURRENT["EARNINGS"] + CURRENT["EARLIER"]["FINANCE"]) | {
        "OperatingIncomeLoss", "Assets", "Liabilities", "CashAndCashEquivalentsAtCarryingValue", CURRENT["OPERATING"]["SHARES_TAG"]}
    catalog_fields = ("form", "acceptanceDateTime", "filingDate", "reportDate", "accessionNumber", "primaryDocument")
    for row in report["discoveryLeads"]:
        evidence = row["filingScreen"]
        for kind, digest in evidence.get("rawSourceSha256", {}).items():
            folder = "catalogs" if kind == "catalog" else "facts"
            filename = f"{row['cik']:010}.json.gz"
            raw = gzip.decompress((source / folder / filename).read_bytes())
            assert HASH(raw) == digest
            full = json.loads(raw)
            entry = {"cik": full["cik"], "originalSourceSha256": digest}
            if kind == "catalog":
                recent = full["filings"]["recent"]
                indices = [i for i, form in enumerate(recent["form"]) if form in ("10-K", "10-Q", "10-K/A", "10-Q/A")
                           and recent["acceptanceDateTime"][i]
                           and datetime.fromisoformat(recent["acceptanceDateTime"][i].replace("Z", "+00:00")) < cutoff]
                entry |= {"sic": full["sic"], "filings": {"recent": {key: [recent[key][i] for i in indices] for key in catalog_fields}}}
            else:
                accession = evidence["filing"]["accession"]
                tree = full["facts"].get("us-gaap", {})
                compacted = {}
                for tag in sorted((annual_tags | quarterly_tags) & tree.keys()):
                    units = {unit: [fact for fact in values if fact["accn"] == accession or
                                     (tag in annual_tags and fact["form"] == "10-K" and fact["filed"] < day)]
                             for unit, values in tree[tag]["units"].items() if unit in ("USD", "shares")}
                    compacted[tag] = {"units": units}
                entry["facts"] = {"us-gaap": compacted}
            (destination / folder).mkdir(parents=True, exist_ok=True)
            (destination / folder / filename).write_bytes(gzip.compress(json.dumps(entry, separators=(",", ":")).encode(), mtime=0))


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    modes = cli.add_subparsers(dest="mode", required=True)
    discovery = modes.add_parser("leads")
    for name in ("snapshot", "sponsor", "listings", "iwb", "itot"):
        discovery.add_argument(name, type=Path)
    discovery.add_argument("--minimum-weight", type=float, default=0.0008)
    intake = modes.add_parser("screen")
    intake.add_argument("leads", type=Path)
    intake.add_argument("cached", type=Path)
    intake.add_argument("--cutoff", type=datetime.fromisoformat, required=True)
    intake.add_argument("--max-filing-age-days", type=int, required=True)
    intake.add_argument("--charts", type=Path)
    intake.add_argument("--compact-sources", type=Path)
    args = cli.parse_args()
    if args.mode == "leads":
        report = leads(args.snapshot, args.sponsor, args.listings, {"IWB": args.iwb, "ITOT": args.itot}, args.minimum_weight)
    else:
        report = READ(args.leads)
        assert args.cutoff.tzinfo and report["formation"] == args.cutoff.astimezone(CURRENT["ZONE"]).date().isoformat()
        report["cutoff"] = args.cutoff.isoformat()
        report["maximumFilingAgeDays"] = args.max_filing_age_days
        health_rules = READ(ECON["REGISTER"])
        report["sources"] = {"discoveryLeadsSha256": HASH(args.leads.read_bytes()),
                             "healthRulesSha256": HASH(ECON["REGISTER"].read_bytes())}
        paired = []
        for row in report["discoveryLeads"]:
            result = row["filingScreen"] = finance_status(row, args.cached, args.cutoff, args.max_filing_age_days, health_rules)
            if "routeInput" in result:
                paired.append((result, result.pop("routeInput")))
        if paired:
            routes = CURRENT["EARLIER"]["route_companies"]([metadata for _, metadata in paired])
            for (result, _), route in zip(paired, routes, strict=True):
                result["route"] = route
                if route["route"] != "operating":
                    result["status"] = "outside-operating-scope"
        if args.charts is not None:
            for row in report["discoveryLeads"]:
                if row["filingScreen"]["status"] == "needs-qualified-price":
                    row["priceLead"] = price_lead(row, args.charts, report["formation"])
        if args.compact_sources is not None:
            compact_sources(report, args.cached, args.compact_sources)
    print(json.dumps(report, indent=2, sort_keys=True, allow_nan=False))
