"""Recover original diluted share counts for two matured seven-year replays."""

import argparse
import gzip
import json
import math
from pathlib import Path
import re
import runpy

SCRIPTS = Path(__file__).resolve().parent
CAPS = runpy.run_path(str(SCRIPTS / "valuation-research-capped-combination-transfer.py"))
BROAD = CAPS["BROAD"]
OLD = runpy.run_path(str(SCRIPTS / "valuation-research-september-2003-formation.py"))
INTERIM = runpy.run_path(str(SCRIPTS / "valuation-research-march-2020-interim-score.py"))
RESEARCH = BROAD["RESEARCH"]
REGISTRATION = RESEARCH / "fair-value-seven-year-diluted-shares-registration.json"
READ, HASH = BROAD["READ"], BROAD["HASH"]
GROWTH = CAPS["GROWTH"]


def pinned(path, expected):
    raw = path.read_bytes()
    if HASH(raw) != expected:
        raise ValueError(f"Unexpected source digest for {path.name}")
    return raw


def original_statement(folder, row, year):
    filing = row["filing"]
    path = folder / "filings" / f"{row['issuerId']}.txt.gz"
    raw = gzip.decompress(path.read_bytes())
    assert HASH(raw) == filing["sha256"], path
    source = raw.decode("latin-1")
    info = row["statement"] if year == "2003" else row["source"]
    kind = info["documentType"] if year == "2003" else info["document"]
    for doc in re.findall(r"(?is)<document>(.*?)</document>", source):
        type_match = re.search(r"<TYPE>(\S+)", doc)
        if type_match is None or type_match[1] != kind:
            continue
        contents = doc.split("<TEXT>", 1)[1].split("</TEXT>", 1)[0]
        tables = list(OLD["tables"](contents)) + list(OLD["plain_statements"](contents))
        match = next((rows for key, _, rows in tables if key == info["table"]), None)
        if match:
            values = info.get("rows", info.get("values"))
            return source, match, values["netIncome"][0]
    raise ValueError(f"Original income statement is missing for {row['ticker']}.")


def dates_in_table(rows, year):
    year_pattern = re.compile(r"(?<!\d)199\d(?!\d)") if year <= 1998 else OLD["YEAR"]
    for cells in rows[:12]:
        text = OLD["SHORT_DATE"].sub(r"20\1", " ".join(cells))
        if year <= 1998:
            text = re.sub(r"\b\d{1,2}/\d{1,2}/(9[0-9])(?!\d)", r"19\1", text)
        years = [int(x) for x in year_pattern.findall(text)]
        if year in years and year - 1 in years:
            return years
    return []


def cover_counts(source):
    cover = source.split("</SEC-HEADER>", 1)[1]
    opening = OLD["clean"](cover[:38000])
    opening = re.split(r"documents incorporated by reference", opening, flags=re.I)[0]
    number = r"(\d{1,3}(?:,\d{3}){1,3})"
    patterns = (
        r"(?:shares of (?:the registrant's )?common stock outstanding|number of shares outstanding)"
        r"[^.;]{0,130}?(?:was|were|:)\s*" + number,
        number + r"\s+(?:shares of (?:the registrant's )?common stock|shares)\b[^.;]{0,90}?\boutstanding\b",
    )
    return {int(x.replace(",", "")) for pattern in patterns for x in re.findall(pattern, opening, re.I)}


def denominators(rows, years, year):
    shares, eps = set(), set()
    pending, section = "", ""
    for row in rows:
        label = re.sub(r"\s*(?:\(\d+\)|[.=:]+)+\s*$", "", row[0].strip().casefold())
        if not re.search("[a-z]", label):
            continue
        values = [OLD["amount"](re.sub(r"(?<!\d)\.(?=\d)", "0.", x)) for x in row[1:]]
        if not values:
            if re.search(r"average.*shares|shares used", label):
                section = "shares"
            elif re.search(r"(?:earnings|income|loss).*per (?:common )?share", label):
                section = "diluted-eps" if "dilut" in label else "eps"
            pending = label
            continue
        joint = f"{pending} {label}".strip()
        columns = [values[years.index(y)] for y in (year, year - 1)] if len(values) == len(years) else []
        if columns and all(x is not None for x in columns):
            pair = tuple(float(x) for x in columns)
            share_label = bool(re.search(r"average.*shares|shares used|shares outstanding", joint))
            has_dilution = ("dilut" in joint or section == "diluted-eps") and "basic" not in label
            if (share_label and has_dilution) or (label == "diluted" and section == "shares"):
                if min(pair) >= 50:
                    shares.add(pair)
            elif has_dilution and (re.search(r"per (?:common )?share", joint) or label == "diluted"
                                   or section == "diluted-eps"):
                if max(map(abs, pair)) < 250:
                    eps.add(pair)
        pending = ""
    return shares, eps


def reported_shares(folder, row, year):
    source, rows, earnings = original_statement(folder, row, year)
    year_int = int(row["facts"]["current"]["end"][:4])
    years = dates_in_table(rows, year_int)
    if not years:
        return None
    counts, eps = denominators(rows, years, year_int)
    issued = cover_counts(source)
    confirmed = {}
    for reported in counts:
        for unit in (1, 1000, 1_000_000):
            pair = tuple(x * unit for x in reported)
            if not 1e6 <= min(pair) <= max(pair) <= 50e9:
                continue
            cover = {n for n in issued if 2 / 3 <= pair[0] / n <= 1.5}
            earnings_check = any(all(abs(n / s - e) <= max(0.011, abs(n / s) * 0.015)
                                     for n, s, e in zip(earnings, pair, values, strict=True)) for values in eps)
            if len(cover) == 1 or earnings_check:
                confirmed[pair] = ({"coverShares": next(iter(cover))} if len(cover) == 1 else {"source": "diluted EPS reconciliation"})
    if len(confirmed) != 1:
        return None
    ((current, prior), basis), = confirmed.items()
    return {"current": current, "prior": prior, "logShareGrowth": math.log(current / prior), "evidence": basis}


def estimates(book, folder, year, parameters, *, supplemental_shares=None, horizon=7):
    formation = book["formation"]
    original = book.get("eligible", book.get("included"))
    candidates, qualified = [], set()
    misses = {}
    for row in original:
        row = row | {"price": row["formationClose"], "weight": row.get("weight", row.get("spyHoldingValue")),
                     "securityId": "legacy:" + row["ticker"]}
        facts = row["facts"]
        if not facts or min(term["operatingIncome"] for term in facts.values()) <= 0:
            misses[row["ticker"]] = "positive-comparable-operating-income-unavailable"
            continue
        earnings = reported_shares(folder, row, year) or (supplemental_shares or {}).get(row["issuerId"])
        if not earnings:
            misses[row["ticker"]] = "reported-diluted-share-basis-unresolved"
        else:
            qualified.add(row["securityId"])
        candidates.append(row | {"shareEvidence": earnings})
    _, base = BROAD["OPERATING"]["forecast_operators"](candidates, formation, use_comparable_shares=True)
    sources = {r["issuerId"]: r for r in candidates}
    config = READ(BROAD["ECONOMICS"]["REGISTER"])
    cash = {r["issuerId"]: {str(h): {"normalizedOwnerCash": None} for h in config["horizons"]} for r in base}
    combined = BROAD["ECONOMICS"]["forecast_formation"](formation, base, sources, cash, {}, config)
    matched = []
    for row in combined["rows"]:
        if row["securityId"] not in qualified or row["forecasts"][str(horizon)][GROWTH] is None:
            continue
        signal = row["signals"]
        growth = signal and signal["revenueGrowth"] > 0
        matched.append(CAPS["prepared"](row, horizon, parameters) | {"positiveRevenueGrowth": bool(growth),
                                                               "capitalizationProxy": row["price"] * row["shareEvidence"]["current"]})
    return {"formation": formation, "rows": matched, "missing": misses,
            "qualifiedShareCounts": len(qualified), "peerCenter": combined["medianMultiple"]}


def window_report(forecast, outcome, prices, rules, params, market):
    start, end = forecast["formation"], outcome["terminal"]
    assert start == outcome["formation"]
    k = str(rules["horizon"])
    seen = {r["ticker"]: r for r in outcome["paired"]}
    ratio = prices[end] / prices[start]
    if "indexPriceRatio" in outcome:
        assert math.isclose(outcome["indexPriceRatio"], ratio, rel_tol=1e-6, abs_tol=0.001)
    rows = [r for r in forecast["rows"] if r["positiveRevenueGrowth"]]
    marks, proofs = {}, {}
    for row in rows:
        candidate = seen.get(row["ticker"])
        actual = None
        if candidate:
            assert row["price"] == candidate.get("price", candidate.get("formationClose"))
            assert row["weight"] == candidate["weight"]
            actual = candidate["actual"]
        quote = {"formationClose": row["price"], "marketCap": row["weight"], "observed": {k: actual}}
        marks[row["securityId"]] = quote
        proofs[row["ticker"]] = {"formationPrice": row["price"], "capitalizationProxy": row["capitalizationProxy"],
                                 "dilutedShares": row["shareEvidence"], "observed": actual, "forecasts": row["forecasts"][k]}
    methods = (*CAPS["CONTROLS"], GROWTH, CAPS["BLEND"], CAPS["QUARTER"], *params)
    selected = [r for r in rows if r["capitalizationProxy"] >= rules["minimumMarketCapUsd"]]
    reports = {"allComparableGrowers": BROAD["matched_metrics"](rows, marks, rules["horizon"], ratio, methods=methods),
               "atLeast50B": BROAD["matched_metrics"](selected, marks, rules["horizon"], ratio, methods=methods)}
    factor = market["multipliers"][k]
    adjusted = [row | {"forecasts": {k: {method: target * factor for method, target in row["forecasts"][k].items()}}}
                for row in rows]
    market_comparison = BROAD["matched_metrics"](adjusted, marks, rules["horizon"], ratio, methods=methods)
    return {"formation": start, "terminal": end, "qualifiedShareCounts": forecast["qualifiedShareCounts"],
            "formationPeerMultiple": forecast["peerCenter"], "withholds": forecast["missing"],
            "sizing": "Original fund holding value; subset estimated from formation price times diluted shares.",
            "comparisons": reports, "marketScenario": market | {"comparison": market_comparison}, "evidence": proofs}


def create_forecasts(folder, rules, parameters):
    forecasts = {}
    for year, filing in rules["formationObjects"].items():
        path = folder / year
        book = json.loads(pinned(path / "forecast.json", filing["forecast"]))
        forecasts[year] = estimates(book, path, year, parameters)
    return {"registrationSha256": HASH(REGISTRATION.read_bytes()), "forecastsByYear": forecasts}


def run(folder, freeze_path=None):
    rules = READ(REGISTRATION)
    parameters = READ(CAPS["REGISTER"])["candidates"]
    if freeze_path is None:
        return create_forecasts(folder, rules, parameters)
    forecasts = READ(freeze_path)
    assert forecasts["registrationSha256"] == HASH(REGISTRATION.read_bytes())
    assert freeze_path.read_text() == encode(create_forecasts(folder, rules, parameters))
    index = folder / "^GSPC.json"
    pinned(index, rules["indexSha256"])
    prices, _ = INTERIM["CHART"]["chart_data"](index)
    scenario = json.loads(pinned(folder / "market-scenario.json", rules["marketScenarioSha256"]))
    windows = []
    for year, filing in rules["formationObjects"].items():
        outcome = json.loads(pinned(folder / year / "outcome.json", filing["outcome"]))
        assert outcome["forecastSha256"] == filing["forecast"]
        market = scenario["cohorts"][outcome["formation"]]["market"]
        windows.append(window_report(forecasts["forecastsByYear"][year], outcome, prices, rules, parameters, market))
    return {"registrationSha256": forecasts["registrationSha256"], "forecastSha256": HASH(freeze_path.read_bytes()),
            "scope": rules["scope"], "windows": windows}


def encode(report):
    return json.dumps(report, indent=2, sort_keys=True, allow_nan=False) + "\n"


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source_directory", type=Path)
    parser.add_argument("--frozen", type=Path, help="verify and score the archived forecast file")
    args = parser.parse_args()
    print(encode(run(args.source_directory, args.frozen)), end="")
