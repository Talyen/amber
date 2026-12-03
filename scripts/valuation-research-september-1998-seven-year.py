"""Reconstruct a seven-year large operating-company comparison from September 1998."""

import argparse
from datetime import date, datetime
from decimal import Decimal
import gzip
import json
import math
from pathlib import Path
import re
import runpy
from zoneinfo import ZoneInfo

HERE = Path(__file__).resolve().parent
PRIOR = runpy.run_path(str(HERE / "valuation-research-crisis-seven-year.py"))
DILUTED, OLD, READ, HASH, RESEARCH = (PRIOR[key] for key in ("DILUTED", "OLD", "READ", "HASH", "RESEARCH"))
EARLY = runpy.run_path(str(HERE / "valuation-research-december-2000-seven-year.py"))
VANGUARD = runpy.run_path(str(HERE / "valuation-research-december-1996-formation.py"))
REGISTER = RESEARCH / "fair-value-september-1998-seven-year-registration.json"
FREEZE = RESEARCH / "fair-value-september-1998-seven-year-freeze.json"
MARKET = RESEARCH / "fair-value-september-1998-seven-year-market.json"

ALIASES = {
    "AHP": ("americanhomeproducts",), "AIT": ("ameritech",),
    "BMY": ("bristolmyerssquibb",), "BEL": ("bellatlantic",), "BLS": ("bellsouth",),
    "CSCO": ("ciscosystems",), "CPQ": ("compaqcomputer",), "DD-OLD": ("ei du pont de nemours", "dupont", "dupontdenemours"),
    "DELL-OLD": ("dellcomputer",), "DIS": ("waltdisney", "disneywalt"),
    "GE": ("generalelectric",), "GTE": ("gte",), "HD": ("homedepot",),
    "IBM": ("internationalbusinessmachines", "ibm"), "JNJ": ("johnsonjohnson",),
    "LLY": ("elililly", "lillyeli"), "MO": ("philipmorris", "philipmorriscompanies"),
    "PFE": ("pfizer",), "PG": ("proctergamble",), "RD": ("royaldutchpetroleum",),
    "WCOM": ("mciworldcom", "worldcom"),
}


def name_key(name):
    key = OLD["name_key"](name)
    return re.sub(r"(corporation|company|incorporated|companies|corp|inc|cos|co)$", "", key)


def matches(positions, ticker, name):
    keys = {name_key(name)} | {name_key(alias) for alias in ALIASES.get(ticker, ())}
    values = {mark for label, mark in positions if name_key(label) in keys}
    return next(iter(values)) if len(values) == 1 else None


def sei_positions(path):
    source = path.read_text(encoding="latin-1")
    assert "CONFORMED PERIOD OF REPORT:\t19980930" in source
    assert "SEI INDEX FUNDS -- SEPTEMBER 30, 1998" in source
    body = source.split("S&P 500 INDEX PORTFOLIO", 1)[1].split("Total Common Stocks", 1)[0]
    rows = VANGUARD["vanguard_positions"](body)
    assert 480 <= len(rows) <= 510, (path, len(rows))
    return list(rows.items())


def reconcile_nominal(shares, value, second):
    candidate = (Decimal(value) / shares * 16).to_integral_value() / 16
    if abs(candidate * shares - value) <= Decimal("0.5") and second:
        units, rounded_value = second
        if abs(candidate * units - rounded_value * 1000) <= Decimal("500.5"):
            return candidate
    return None


def checked(directory, name, pin):
    path = directory / name
    assert HASH(path.read_bytes()) == pin["sha256"], name
    return path


def diluted_share_proofs(directory, rows, notes):
    proofs = {}
    for row in rows:
        note = notes.get(row["ticker"])
        if not note:
            continue
        assert row["facts"]["current"]["end"] == note["periodEnd"]
        cik = row["issuerId"]
        raw = gzip.decompress((directory / "filings" / (cik + ".txt.gz")).read_bytes())
        assert HASH(raw) == row["filing"]["sha256"]
        text = OLD["clean"](raw.decode("latin-1"))
        line = " ".join([note["label"], *note["reported"]])
        assert line.casefold() in text.casefold(), row["ticker"]
        current, prior = (float(note["reported"][index].replace(",", "")) * 1e6 for index in note["indices"])
        proofs[cik] = {"current": current, "prior": prior, "logShareGrowth": math.log(current / prior),
                       "evidence": {"source": "original filing diluted earnings note", "label": note["label"]}}
    return proofs


def freeze(directory, ledger):
    rules = READ(REGISTER)
    start, end = rules["formation"], rules["terminal"]
    history = RESEARCH / "history.json"
    assert HASH(history.read_bytes()) == rules["historySha256"] and HASH(ledger.read_bytes()) == rules["ledgerSha256"]
    for manifest in (history, ledger):
        for entry in READ(manifest)["reservations"].values():
            assert entry.get("status") == "spent" or end < entry["from"] or start > entry["through"]
    for name, digest in rules["modelInputs"].items():
        assert HASH((RESEARCH / name).read_bytes()) == digest
    files = {name: checked(directory, name, pin) for name, pin in rules["formationInputs"].items()}
    roster = READ(files["formation-issuers.json"])
    authoritative = EARLY["original_filings"](files["edgar-1998-q3.idx"], {row["issuerId"] for row in roster}, start)
    first_fund = PRIOR["plain_spy"](files["spy-1998.txt"], 1998, 502)
    holdings = sorted(first_fund, key=lambda row: -row[2])[:rules["positions"]]
    second_fund = sei_positions(files["sei-index-1998.txt"])
    power = READ(RESEARCH / "fair-value-earnings-power-registration.json")["model"]
    entered, omitted = [], []
    for row, mark in zip(roster, holdings, strict=True):
        name, ticker = row["name"], row["ticker"]
        assert (name, row["shares"], row["weight"]) == mark
        filed = row["filing"]
        price = reconcile_nominal(*mark[1:], matches(second_fund, ticker, name))
        selected = authoritative.get(row["issuerId"])
        if filed:
            assert selected and (filed["date"], filed["form"], filed["url"], filed["issuer"]) == (
                selected[0], selected[1], "https://www.sec.gov/Archives/" + selected[2], selected[3])
        else:
            assert selected is None
        if not filed or not price or ticker in rules["complexBusinesses"]:
            reason = ("original-filing-unavailable" if not filed else "formation-mark-unconfirmed" if not price
                      else "outside-operating-model")
            omitted.append({"ticker": ticker, "reason": reason})
            continue
        statement = EARLY["old_filing"](directory, row, start, pre_1998=True)
        raw = gzip.decompress((directory / "filings" / (row["issuerId"] + ".txt.gz")).read_bytes())
        header = raw.decode("latin-1").split("</SEC-HEADER>", 1)[0]
        sic = re.search(r"STANDARD INDUSTRIAL CLASSIFICATION:[^\n]+\[(\d+)\]", header)
        route, = OLD["EARLIER"]["route_companies"]([{"sic": int(sic[1]) if sic else None, "businessFacts": {}}])
        period = date.fromisoformat(statement["periodEnd"])
        fields = statement["values"]
        if route["route"] != "operating":
            reason = "outside-operating-model"
        elif not 0 < (date.fromisoformat(start) - period).days <= rules["maxFilingAgeDays"]:
            reason = "stale-filing"
        elif "operatingIncome" not in fields or min(fields["operatingIncome"][0]) <= 0 or fields["netIncome"][0][0] <= 0:
            reason = "comparable-positive-operating-income-unavailable"
        else:
            reason = None
        if reason:
            omitted.append({"ticker": ticker, "reason": reason})
            continue
        periods = (period, period.replace(year=period.year - 1))
        facts = {term: OLD["period"](periods[i], statement["months"]) |
                 {key: fields[key][0][i] for key in ("revenue", "operatingIncome")}
                 for i, term in enumerate(("current", "prior"))}
        entered.append(row | {"formationClose": float(price), "facts": facts,
                              "statement": {"documentType": statement["document"], "table": statement["table"], "rows": fields},
                              "signals": OLD["POWER"]["signals"](facts, power)})
    caps = READ(RESEARCH / "fair-value-capped-transfer-registration.json")["candidates"]
    supplements = diluted_share_proofs(directory, entered, rules["verifiedDilutedShareNotes"])
    forecasts = DILUTED["estimates"]({"formation": start, "included": entered}, directory, "2003", caps,
                                    supplemental_shares=supplements)
    return {"formation": start, "terminal": end, "registrationSha256": HASH(REGISTER.read_bytes()),
            "excluded": omitted, "forecast": forecasts}


def interval_splits(path, start, end):
    chart, = READ(path)["chart"]["result"]
    zone = ZoneInfo("America/New_York")
    splits = {datetime.fromtimestamp(event["date"], zone).date().isoformat(): event["numerator"] / event["denominator"]
              for event in chart.get("events", {}).get("splits", {}).values()}
    return {date: factor for date, factor in splits.items() if start < date <= end}


def terminal_marks(directory, rules):
    reader = runpy.run_path(str(HERE / "valuation-research-september-2005.py"))
    groups = []
    for name, header, scale in (
        ("spy-2005.htm", "SPDR Trust Series 1Schedule of Investments", 1),
        ("vanguard-2005.htm", "Vanguard 500 Index Fund Schedule of Investments", 1000),
    ):
        raw = checked(directory, name, rules["sources"][name]).read_bytes()
        holdings = reader["holdings"](raw, header, "September 30, 2005", scale)
        groups.append(reader["unique_marks"](holdings))
    return reader["contemporaneous_key"], groups


def score(directory, forecast_path):
    registered = READ(REGISTER)
    receipt = READ(FREEZE)
    market_rules = READ(MARKET)
    assert HASH(forecast_path.read_bytes()) == receipt["objects"]["forecast.json"] == market_rules["forecastSha256"]
    assert receipt["registrationSha256"] == market_rules["registrationSha256"] == HASH(REGISTER.read_bytes())
    assert datetime.fromisoformat(receipt["frozenAtUtc"]) <= datetime.fromisoformat(market_rules["preparedAtUtc"])
    forecast = READ(forecast_path)
    start, end = forecast["formation"], forecast["terminal"]
    assert (start, end) == (registered["formation"], registered["terminal"])
    key, funds = terminal_marks(directory, market_rules)
    chart_dir = directory / "charts"
    charts = READ(checked(directory, "charts/manifest.json", market_rules["sources"]["charts/manifest.json"]))
    series = DILUTED["INTERIM"]["CHART"]["chart_data"]
    index_path = checked(chart_dir, "^GSPC.json", charts["^GSPC"])
    index, _ = series(index_path)
    ratio = index[end] / index[start]
    rows, records = [], []
    for row in forecast["forecast"]["rows"]:
        if not row["positiveRevenueGrowth"]:
            continue
        ticker = row["ticker"]
        action = market_rules["actions"][ticker]
        for entry in action.get("evidence", []):
            raw = checked(directory, entry["file"], market_rules["sources"][entry["file"]])
            as_text = OLD["clean"](raw.read_text(encoding="latin-1")).casefold()
            assert all(token.casefold() in as_text for token in entry["tokens"]), (ticker, entry["file"])
        terminal_name = action.get("terminalName", row["name"])
        quotes = [book.get(key(terminal_name)) for book in funds]
        price, reason = None, action.get("withhold")
        if reason is None and (quotes[0] is None or quotes[0] != quotes[1]):
            reason = "terminal-fund-close-unconfirmed"
        if reason is None:
            symbol = action.get("chartSymbol", ticker)
            chart = checked(chart_dir, symbol + ".json", charts[symbol])
            assert READ(chart)["chart"]["result"][0]["meta"]["symbol"] == symbol
            closes, source_splits = series(chart)
            counted = interval_splits(chart, start, end)
            if counted != action["splits"] or set(counted) != {date for date in source_splits if start < date <= end}:
                reason = "intervening-share-action-unverified"
            elif not closes.get(start) or not closes.get(end):
                reason = "chart-endpoint-unavailable"
            else:
                original_share_close = float(quotes[0]) * math.prod(counted.values())
                chart_equivalent = row["price"] * closes[end] / closes[start]
                if abs(chart_equivalent / original_share_close - 1) <= market_rules["maximumRatioDifference"]:
                    price = original_share_close
                else:
                    reason = "chart-fund-ratio-disagreement"
        rows.append({"issuerId": row["issuerId"], "name": ticker, "price": row["price"],
                     "weight": row["capitalizationProxy"], "observed": price, "indexRatio": ratio,
                     "forecasts": row["forecasts"]["7"]})
        records.append({"ticker": ticker, "nominalTerminalMarks": [float(quote) if quote is not None else None for quote in quotes],
                        "capitalizationProxy": row["capitalizationProxy"], "observedOriginalShareClose": price,
                        "status": reason or "verified"})
    style = runpy.run_path(str(HERE / "valuation-research-broad-adaptive-style.py"))
    rank = runpy.run_path(str(HERE / "valuation-research-shortlist-ranking.py"))
    decide = READ(RESEARCH / "fair-value-undervaluation-registration.json")
    ranking = READ(rank["REGISTER"])
    rate, discount = decide["benchmarkRates"][0], decide["minimumDiscount"]
    methods = ("equalBlendCappedAt40Pct", "upsideProtected", "growthAtReasonablePrice", "fixed8", "fixed10")
    groups = {}
    for minimum in (registered["primaryCapitalizationUsd"], registered["sensitivityCapitalizationUsd"]):
        candidates = [row for row in rows if row["weight"] >= minimum]
        windows = {start: candidates}
        groups[str(minimum)] = {"priceAndCalls": style["report_methods"](windows, methods, rate, discount, 7),
                                "sameSize": rank["compare"](windows, methods, 7, rate, discount, ranking)}
    return {"formation": start, "terminal": end, "indexPriceRatio": ratio, "sourceForecastSha256": market_rules["forecastSha256"],
            "scope": "Historical development evidence", "coverage": records, "groups": groups}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    build = modes.add_parser("freeze")
    build.add_argument("directory", type=Path)
    build.add_argument("ledger", type=Path)
    evaluate = modes.add_parser("score")
    evaluate.add_argument("directory", type=Path)
    evaluate.add_argument("forecast", type=Path)
    args = parser.parse_args()
    output = freeze(args.directory, args.ledger) if args.mode == "freeze" else score(args.directory, args.forecast)
    print(json.dumps(output, indent=2, sort_keys=True, allow_nan=False))
