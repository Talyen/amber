"""Reconstruct a seven-year September 2002 operating-company comparison."""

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
DILUTED = runpy.run_path(str(HERE / "valuation-research-seven-year-diluted-shares.py"))
OLD, BROAD = DILUTED["OLD"], DILUTED["BROAD"]
READ, HASH = DILUTED["READ"], DILUTED["HASH"]
RESEARCH = HERE.parent / "research/valuation"
REGISTER = RESEARCH / "fair-value-crisis-seven-year-registration.json"
FORMATION, TERMINAL = "2002-09-30", "2009-09-30"
ALIASES = {
    "ABT": ("abbottlab", "abbottlaboratories"),
    "CVX": ("chevrontexacocorp", "chevroncorp"),
    "JNJ": ("johnsonjohnsoncompany", "johnsonjohnson"),
    "KO": ("cocacolaco", "thecocacolaco"),
    "LLY": ("lillyelico", "elilillyco"),
    "MO": ("philipmorriscosinc", "philipmorriscompaniesinc", "altriagroupinc"),
    "PG": ("proctergambleco", "theproctergambleco"),
    "T": ("sbccommunicationsinc", "attinc"),
    "UPS": ("unitedparcelserviceincb", "unitedparcelserviceinc", "unitedparcelserviceincclassb"),
    "VIA-B": ("viacominc", "viacomincb", "viacomincclassb"),
    "WFC": ("wellsfargoco", "wellsfargocompany"),
}


def key(name):
    return OLD["name_key"](re.sub(r"\s*\([a-z2-9]\)$", "", name, flags=re.I))


def as_int(value):
    return int(value.replace(",", ""))


def plain_spy(path, year, expected_positions=500):
    doc = path.read_text(encoding="latin-1")
    start = re.search(rf"SCHEDULE OF INVESTMENTS\s+SEPTEMBER 30, {year}", doc, re.I)
    stop = r"(?im)^\s*Total (?:Common Stocks|Investments)\b"
    body, _ = re.split(stop, doc[start.end():], maxsplit=1)
    rows = []
    previous = ""
    for line in body.splitlines():
        mark = re.fullmatch(r"\s*(.*?)[.]{2,}\s+([\d,]+)\s+\$?\s*([\d,]+)\s*", line)
        if mark:
            name, units, value = mark.groups()
            if line.startswith("  "):
                name = previous.strip() + " " + name
            rows.append((name.strip(), as_int(units), as_int(value)))
        previous = line
    assert len(rows) == expected_positions, (path, len(rows))
    return rows


def html_ivv(path):
    doc = path.read_text(encoding="latin-1")
    start = doc.index('<A NAME="toc24399_4"></A>')
    stop = doc.index('<A NAME="toc24399_5">', start)
    body = doc[start:stop]
    assert re.search(r"September&nbsp;30, 2009", body[:1300], re.I)
    out = {}
    for row in OLD["ROW"].findall(body):
        cells = [v for v in map(OLD["clean"], OLD["CELL"].findall(row)) if v and v != "$"]
        if len(cells) == 4 and re.fullmatch(r"[\d,]+", cells[1]) and re.fullmatch(r"[\d,]+", cells[2]):
            name, shares, value, _ = cells
            mark = OLD["fund_price"](as_int(shares), as_int(value))
            name = key(name)
            assert name not in out or out[name] == mark, name
            out[name] = mark
    # The filing summarizes smaller positions by industry.
    assert len(out) >= 40, len(out)
    return out


def lookup(marks, ticker, name):
    choices = set(ALIASES.get(ticker, ())) | {key(name)}
    prices = {marks[k] for k in choices if k in marks}
    return next(iter(prices)) if len(prices) == 1 else None


def checked(directory, name, evidence):
    path = directory / name
    assert HASH(path.read_bytes()) == evidence["sha256"], name
    return path


def filing_share_notes(directory, rows, supplements):
    counts = {}
    for row in rows:
        cik = row["issuerId"]
        if row["ticker"] not in supplements:
            continue
        note = supplements[row["ticker"]]
        assert row["filing"]["periodEnd"] == note["periodEnd"]
        raw = gzip.decompress((directory / "filings" / f"{cik}.txt.gz").read_bytes())
        assert HASH(raw) == row["filing"]["sha256"]
        cleaned = OLD["clean"](raw.decode("latin-1")).casefold()
        marker = " ".join([note["label"], *note["reported"]]).casefold()
        assert marker in cleaned, row["ticker"]
        current, prior = (float(value.replace(",", "")) * 1e6 for value in note["reported"][:2])
        counts[cik] = {"current": current, "prior": prior, "logShareGrowth": math.log(current / prior),
                       "evidence": {"source": "original filing diluted share reconciliation", "label": note["label"]}}
    return counts


def in_window_splits(path):
    chart, = READ(path)["chart"]["result"]
    nyse = ZoneInfo("America/New_York")
    splits = {datetime.fromtimestamp(r["date"], nyse).date().isoformat(): r["numerator"] / r["denominator"]
              for r in chart.get("events", {}).get("splits", {}).values()}
    return {day: factor for day, factor in splits.items() if FORMATION < day <= TERMINAL}


def dated_terminal_close(directory, evidence):
    source = checked(directory, evidence["file"], evidence).read_text(encoding="latin-1")
    assert evidence["heading"] in OLD["clean"](source)
    for row in OLD["ROW"].findall(source):
        cells = [c for c in map(OLD["clean"], OLD["CELL"].findall(row)) if c and c != "$"]
        if len(cells) == 5 and cells[0] == "7/1/2009" and cells[1] == "9/30/2009":
            value = cells[-1].replace("$", "").strip()
            if value == evidence["nominal"]:
                return Decimal(value)
    raise ValueError(f"Expected dated nominal close not found in {evidence['file']}")


def verify_filing_selection(directory, rules, roster):
    path = checked(directory, "edgar-2002-q3.idx", rules["edgarFormationIndex"])
    candidates = {int(r["cik"]): [] for r in roster}
    with path.open(encoding="latin-1") as index:
        for line in index:
            fields = line.rstrip("\r\n").split("|")
            if len(fields) != 5 or not fields[0].isdigit():
                continue
            cik, _, form, filed, accession = fields
            if int(cik) in candidates and form in {"10-Q", "10-K"} and filed < FORMATION:
                candidates[int(cik)].append((filed, form, "https://www.sec.gov/Archives/" + accession))
    for row in roster:
        available = candidates[int(row["cik"])]
        if row.get("omitted"):
            assert not available, row["ticker"]
        else:
            assert (row["filed"], row["form"], row["url"]) in available
            assert row["filed"] == max(mark[0] for mark in available)


def freeze(directory, rules):
    history = RESEARCH / "history.json"
    assert HASH(history.read_bytes()) == rules["ledgerSha256"]
    for reservation in READ(history)["reservations"].values():
        assert reservation["status"] == "spent" or TERMINAL < reservation["from"] or FORMATION > reservation["through"]
    assert HASH((directory / "formation-issuers.json").read_bytes()) == rules["identityLedgerSha256"]
    roster = READ(directory / "formation-issuers.json")
    verify_filing_selection(directory, rules, roster)
    files = {name: checked(directory, name, rules["fundSources"][name]) for name in ("spy-2002.txt", "ivv-2002.txt")}
    spy = sorted(plain_spy(files["spy-2002.txt"], 2002), key=lambda r: -r[2])[:rules["positions"]]
    ivv = OLD["ivv_positions"](files["ivv-2002.txt"], 2002)
    power = READ(RESEARCH / "fair-value-earnings-power-registration.json")["model"]
    initial, omitted = [], []
    for row, mark in zip(roster, spy, strict=True):
        assert (row["name"], row["shares"], row["value"]) == mark
        name, ticker, cik = row["name"], row["ticker"], row["cik"]
        price = OLD["fund_price"](*mark[1:])
        basic = {"ticker": ticker, "name": name, "issuerId": cik, "formationClose": float(price), "spyHoldingValue": mark[2]}
        reason = row.get("omitted")
        if reason is None and lookup(ivv, ticker, name) != price:
            reason = "formation-price-unconfirmed"
        if reason is not None:
            omitted.append(basic | {"reason": reason})
            continue
        path = directory / "filings" / (cik + ".txt.gz")
        sic, end, accepted, statement, digest = OLD["checked_filing"](path, row, FORMATION)
        assert digest == row["sha256"]
        route, = OLD["EARLIER"]["route_companies"]([{"sic": sic, "businessFacts": {}}])
        if ticker in rules["complexBusinesses"] or route["route"] != "operating":
            reason = "outside-operating-model"
        elif (date.fromisoformat(FORMATION) - end).days > rules["maxFilingAgeDays"]:
            reason = "stale-filing"
        elif not statement or "operatingIncome" not in statement[2]:
            reason = "comparable-operating-earnings-unavailable"
        elif min(statement[2]["operatingIncome"][0]) <= 0 or statement[2]["netIncome"][0][0] <= 0:
            reason = "nonpositive-earnings"
        if reason:
            omitted.append(basic | {"reason": reason, "sic": sic})
            continue
        kind, table, evidence = statement
        periods = (end, end.replace(year=end.year - 1))
        facts = {term: OLD["period"](periods[i], 12 if row["form"] == "10-K" else 3) |
                 {name: evidence[name][0][i] for name in ("revenue", "operatingIncome")}
                 for i, term in enumerate(("current", "prior"))}
        initial.append(basic | {"sic": sic, "filing": {"url": row["url"], "sha256": digest, "acceptedEastern": accepted,
                                                      "periodEnd": end.isoformat()},
                                "statement": {"documentType": kind, "table": table, "rows": evidence}, "facts": facts,
                                "signals": OLD["POWER"]["signals"](facts, power)})
    cap = READ(RESEARCH / "fair-value-capped-transfer-registration.json")["candidates"]
    supplements = filing_share_notes(directory, initial, rules["verifiedDilutedShareNotes"])
    forecasts = DILUTED["estimates"]({"formation": FORMATION, "included": initial}, directory, "2003", cap,
                                    supplemental_shares=supplements)
    return {"formation": FORMATION, "terminal": TERMINAL, "registrationSha256": HASH(REGISTER.read_bytes()),
            "roster": initial, "excluded": omitted, "forecast": forecasts}


def evaluate(directory, forecast, rules):
    spy_path = checked(directory, "spy-2009.txt", rules["fundSources"]["spy-2009.txt"])
    ivv_path = checked(directory, "ivv-2009.htm", rules["fundSources"]["ivv-2009.htm"])
    spy = {key(name): OLD["fund_price"](shares, value) for name, shares, value in plain_spy(spy_path, 2009)}
    ivv = html_ivv(ivv_path)
    chart_dir = directory / "charts"
    assert HASH((chart_dir / "manifest.json").read_bytes()) == rules["chartManifestSha256"]
    sources = READ(chart_dir / "manifest.json")
    actions = directory / "actions"
    assert HASH((actions / "manifest.json").read_bytes()) == rules["actionManifestSha256"]
    notices = READ(actions / "manifest.json")
    series = DILUTED["INTERIM"]["CHART"]["chart_data"]
    index, _ = series(checked(chart_dir, "^GSPC.json", sources["^GSPC"]))
    market_ratio = index[TERMINAL] / index[FORMATION]
    rows, marks, coverage = [], {}, []
    for row in forecast["forecast"]["rows"]:
        ticker, sid = row["ticker"], row["securityId"]
        rows.append(row | {"weight": row["capitalizationProxy"]})
        source = sources.get(ticker, {})
        nominal = lookup(spy, ticker, row["name"])
        second_fund = lookup(ivv, ticker, row["name"])
        supplemental = rules["nominalCloseSupplements"].get(ticker)
        archived = dated_terminal_close(directory, supplemental) if supplemental else None
        outcome, reason = None, rules["complexOutcomes"].get(ticker)
        agreement = "two-nominal-fund-marks" if nominal is not None and nominal == second_fund else None
        if agreement is None and second_fund is None and nominal is not None and nominal == archived:
            agreement = "fund-and-dated-nominal-close"
        if reason is None and agreement is None:
            reason = "two-nominal-endpoint-marks-unavailable"
        if reason is None and "sha256" not in source:
            reason = "daily-series-unavailable"
        if reason is None:
            path = checked(chart_dir, ticker + ".json", source)
            chart, changes = series(path)
            relevant = in_window_splits(path)
            notice = notices.get(ticker)
            corroborated = notice["splits"] if notice else {}
            if notice:
                body = checked(actions, notice["file"], notice).read_text(encoding="latin-1")
                content = OLD["clean"](body).casefold()
                assert all(token.casefold() in content for token in notice["tokens"]), ticker
            if relevant != corroborated or {day for day in changes if FORMATION < day <= TERMINAL} != relevant.keys():
                reason = "share-action-unverified"
            elif not chart.get(FORMATION) or not chart.get(TERMINAL):
                reason = "daily-series-endpoints-unavailable"
            else:
                terminal_price = float(nominal * Decimal(math.prod(relevant.values())))
                estimated = row["price"] * chart[TERMINAL] / chart[FORMATION]
                if abs(estimated / terminal_price - 1) <= rules["maxPriceRatioDiscrepancy"]:
                    outcome = terminal_price
                elif nominal == second_fund == archived:
                    outcome, agreement = terminal_price, "two-fund-marks-and-dated-nominal-close"
                else:
                    reason = "daily-ratio-conflicts-with-two-fund-marks"
        coverage.append({"ticker": ticker, "price": row["price"], "capitalizationProxy": row["capitalizationProxy"],
                         "terminal": outcome, "basis": agreement if outcome is not None else None, "reason": reason,
                         "positiveRevenueGrowth": row["positiveRevenueGrowth"]})
        marks[sid] = {"formationClose": row["price"], "marketCap": row["capitalizationProxy"], "observed": {"7": outcome}}
    groups = {}
    for label, subset in (("allProfitable", rows), ("positiveRevenueGrowth", [r for r in rows if r["positiveRevenueGrowth"]])):
        if subset:
            groups[label] = BROAD["matched_metrics"](subset, marks, 7, market_ratio, methods=tuple(subset[0]["forecasts"]["7"]))
    return {"formation": FORMATION, "terminal": TERMINAL, "marketPriceRatio": market_ratio, "groups": groups, "coverage": coverage}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--forecast", type=Path, help="replay after verifying the frozen forecast")
    parser.add_argument("--forecast-sha256")
    options = parser.parse_args()
    registration = READ(REGISTER)
    if options.forecast is None:
        output = freeze(options.directory, registration)
    else:
        path = checked(options.forecast.parent, options.forecast.name, {"sha256": options.forecast_sha256})
        forecast = READ(path)
        assert forecast["registrationSha256"] == HASH(REGISTER.read_bytes())
        output = evaluate(options.directory, forecast, registration)
    print(json.dumps(output, indent=2))
