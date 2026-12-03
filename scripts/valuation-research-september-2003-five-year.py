"""Reuse frozen September 2003 forecasts in the five years ending September 2008."""

import argparse
import json
from pathlib import Path
import re
import runpy

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research/valuation"
REGISTRATION = RESEARCH / "fair-value-september-2003-five-year-registration.json"
SEVEN = runpy.run_path(str(ROOT / "scripts/valuation-research-september-2003-score.py"))
READ, HASH = SEVEN["READ"], SEVEN["HASH"]
FORMATION, INTERIM = SEVEN["FORMATION"], SEVEN["INTERIM"]
DISTRIBUTIONS = {
    **SEVEN["DISTRIBUTIONS"],
    "VZ": ("VZ-dist-2008.htm", ("March 31, 2008", "FairPoint", "Verizon shareowners received"),
           "Verizon shareholders received FairPoint stock during the window."),
}
ALIASES = {
    "KO": ("thecocacolaco", "cocacolaco"),
    "PG": ("theproctergambleco", "proctergambleco"),
    "UPS": ("unitedparcelserviceincb", "unitedparcelserviceincclassbshares"),
}


def freeze(legacy_file, operating_file):
    legacy_pin = READ(RESEARCH / "fair-value-september-2003-seven-year-freeze.json")["objects"]["forecasts.json"]
    operating_pin = READ(RESEARCH / "fair-value-expected-price-freeze.json")["inputs"]["operating-forecasts.json"]
    assert HASH(legacy_file.read_bytes()) == legacy_pin
    assert HASH(operating_file.read_bytes()) == operating_pin
    rules = READ(REGISTRATION)
    legacy = READ(legacy_file)
    assert legacy["formation"] == rules["formation"]
    operating = READ(operating_file)["formations"][rules["formation"]]
    by_issuer = {row["issuerId"]: row for row in operating}
    assert len(by_issuer) == len(operating) == len(legacy["included"])
    rows = []
    for old in legacy["included"]:
        row = by_issuer[old["issuerId"]]
        assert (row["ticker"], row["price"], row["weight"]) == (old["ticker"], old["formationClose"], old["spyHoldingValue"])
        estimates = {name: row["forecasts"]["5"][name] for name in rules["comparisonModels"]}
        assert all(old["forecasts"]["5"][k] == v for k, v in estimates.items() if k in old["forecasts"]["5"])
        rows.append({**{k: old[k] for k in ("issuerId", "ticker", "name", "formationClose", "spyHoldingValue")},
                     "revenueGrowth": (old["signals"] or {}).get("revenueGrowth"), "forecasts": estimates})
    return {"registrationSha256": HASH(REGISTRATION.read_bytes()), "legacySha256": legacy_pin,
            "operatingSha256": operating_pin, "included": rows,
            "excluded": [{k: row[k] for k in ("ticker", "spyHoldingValue", "reason")} for row in legacy["excluded"]]}


def fund_marks(path):
    document = path.read_text(encoding="latin-1")
    if path.name.startswith("spy"):
        start, stop, order = r"<A name='111'>", r"Total Common Stocks", (0, 1, 2)
    else:
        start, stop, order = r"Schedule of Investments \(unaudited\)", r"TOTAL INVESTMENTS BEFORE SHORT-TERM", (1, 0, 2)
    match = re.search(start, document, re.I)
    assert match, path
    body = re.split(stop, document[match.end():], maxsplit=1, flags=re.I)[0]
    assert re.search(r"September(?:&#160;|&nbsp;|\s)30, 2008", body[:1200]), path
    marks = {}
    for row in FORMATION["ROW"].findall(body):
        cells = [cell for cell in map(FORMATION["clean"], FORMATION["CELL"].findall(row)) if cell and cell != "$"]
        if len(cells) != 3:
            continue
        name, shares, value = (cells[i] for i in order)
        if not all(re.fullmatch(r"[\d,]+", v) for v in (shares, value)):
            continue
        key = FORMATION["name_key"](re.sub(r"\s*\([a-z]\)$", "", name, flags=re.I))
        if key in marks:
            raise ValueError(f"Duplicate security in {path.name}: {key}")
        marks[key] = FORMATION["fund_price"](*(int(v.replace(",", "")) for v in (shares, value)))
    assert 465 <= len(marks) <= 505, (path, len(marks))
    return marks


def call_counts(rows, prediction_hurdle, winner_hurdle, model):
    called = [row for row in rows if row["forecasts"][model] >= prediction_hurdle(row)]
    priced = [row for row in rows if row["actual"] is not None]
    resolved = [row for row in called if row["actual"] is not None]
    winners = [row["ticker"] for row in priced if row["actual"] >= winner_hurdle(row)]
    hits = [row["ticker"] for row in resolved if row["ticker"] in winners]
    return {"eligible": len(rows), "matched": len(priced), "winners": len(winners),
            "calls": [row["ticker"] for row in called], "resolvedCalls": len(resolved), "hits": hits,
            "falsePositives": len(resolved) - len(hits), "missedWinners": len(winners) - len(hits)}


def call_scores(rules, rows, market_factor):
    premium = 1 / (1 - rules["minimumDiscount"])
    def comparisons(predict, outcome):
        return {name: call_counts(rows, predict, outcome, name) for name in ("pricedGrowth", "upsideProtected")}

    fixed = {}
    for rate in rules["controlRates"]:
        def hurdle(row, rate=rate):
            return row["formationClose"] * (1 + rate) ** 5 * premium
        fixed[str(rate)] = comparisons(hurdle, hurdle)

    def primary(row):
        return row["formationClose"] * (1 + rules["controlRates"][0]) ** 5 * premium

    return {"fixedHurdles": fixed,
            "beatIndex": comparisons(primary, lambda row: row["formationClose"] * market_factor),
            "beatIndexBy25Pct": comparisons(primary, lambda row: row["formationClose"] * market_factor * premium)}


def score(forecast_file, sha256, outcome_dir, archive):
    forecast = READ(forecast_file)
    assert HASH(forecast_file.read_bytes()) == sha256
    rules = READ(REGISTRATION)
    assert forecast["registrationSha256"] == HASH(REGISTRATION.read_bytes())
    formation, terminal = rules["formation"], rules["terminal"]
    positions = [fund_marks(outcome_dir / name) for name in rules["funds"]]
    benchmark = READ(RESEARCH / "fair-value-market-anchor-registration.json")["marketSources"]["^GSPC.json"]
    index_path = outcome_dir / "^GSPC.json"
    assert HASH(index_path.read_bytes()) == benchmark["sha256"]
    index, _ = INTERIM["CHART"]["chart_data"](index_path)
    market_factor = index[terminal] / index[formation]
    charts = READ(outcome_dir / "chart-urls.json")
    old_outcome = READ(RESEARCH / "fair-value-september-2003-seven-year-score.json")["sources"]
    sources = {name: {"url": url, "sha256": HASH((outcome_dir / name).read_bytes())}
               for name, url in {**rules["funds"], **rules["additionalNotices"]}.items()}
    sources[index_path.name] = benchmark

    def verify_prior(name):
        source = old_outcome[name]
        assert HASH((outcome_dir / name).read_bytes()) == source["sha256"]
        sources[name] = source

    rows = []
    for row in forecast["included"]:
        ticker = row["ticker"]
        chart_name = ticker + ".json"
        actual, split, secondary = None, None, False
        if ticker in DISTRIBUTIONS:
            file, tokens, reason = DISTRIBUTIONS[ticker]
            if file in old_outcome:
                verify_prior(file)
            INTERIM["verify_notice"](outcome_dir / file, *tokens)
        elif chart_name not in charts:
            reason = "A daily series for the original listed share class was unavailable."
        else:
            verify_prior(chart_name)
            key = FORMATION["name_key"](row["name"])
            codes = ALIASES.get(ticker, (key,))
            marks = [{ticker: next((fund[code] for code in codes if code in fund), None)} for fund in positions]
            for _, _, file, *_ in SEVEN["SPLITS"].get(ticker, []):
                verify_prior(file)
            priced = {**row, "securityId": ticker}
            def check(tolerance):
                return INTERIM["original_share_price"](priced, outcome_dir, formation, terminal, marks,
                                                       splits=SEVEN["SPLITS"], distributions={}, other={},
                                                       formation_close_tolerance=tolerance)
            actual, split, reason = check(0.015)
            if actual is None and ticker in SEVEN["SPLIT_HISTORIES"]:
                file, *tokens = SEVEN["SPLIT_HISTORIES"][ticker]
                verify_prior(file)
                INTERIM["verify_notice"](outcome_dir / file, *tokens)
                actual, split, reason = check(0.10)
                secondary = actual is not None

        weight = row["spyHoldingValue"]
        errors = {name: 100 * (guess - actual) / row["formationClose"] for name, guess in row["forecasts"].items()} if actual is not None else None
        rows.append({**row, "weight": weight, "actual": actual, "splitFactor": split, "reason": reason,
                     "usedFilingWithSmallChartDiscrepancy": secondary, "errors": errors})

    groups = {}
    for label, group in (("frozenProfitableCohort", rows),
                         ("positiveReportedSalesGrowth", [r for r in rows if (r["revenueGrowth"] or 0) > 0])):
        paired = [row for row in group if row["actual"] is not None]
        strict = [row for row in paired if not row["usedFilingWithSmallChartDiscrepancy"]]
        strict_outcomes = [{**row, "actual": None} if row["usedFilingWithSmallChartDiscrepancy"] else row for row in group]
        weighted = INTERIM["SUMMARY"](paired)
        largest = max(paired, key=lambda row: row["weight"])
        weight = sum(row["weight"] for row in group)
        missing = [row for row in group if row["actual"] is None]
        bounds = {}
        for model in ("pricedGrowth", "upsideProtected"):
            mae = weighted["maePp"]
            difference = (mae[model] - mae["fixed8"]) * weighted["spyHoldingValue"]
            uncertainty = sum(row["weight"] * 100 * abs(row["forecasts"][model] - row["forecasts"]["fixed8"])
                              / row["formationClose"] for row in missing)
            bounds[model] = [(difference - uncertainty) / weight, (difference + uncertainty) / weight]
        groups[label] = {"eligible": len(group), "matchedEligibleWeightShare": weighted["spyHoldingValue"] / weight,
                         "matched": weighted, "strictChartAgreement": INTERIM["SUMMARY"](strict),
                         "largestMatchedIssuer": largest["ticker"],
                         "withoutLargestIssuer": INTERIM["SUMMARY"]([row for row in paired if row != largest]),
                         "differenceFromFixed8BoundsPp": bounds,
                         "calls": call_scores(rules, group, market_factor),
                         "strictChartCalls": call_scores(rules, strict_outcomes, market_factor)}

    return {"role": rules["role"], "formation": formation, "terminal": terminal,
            "registrationSha256": forecast["registrationSha256"], "forecastSha256": sha256,
            "outcomeArchiveSha256": archive, "marketPriceReturn": market_factor - 1, "groups": groups,
            "rows": rows, "excluded": forecast["excluded"], "sources": sources}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="mode", required=True)
    freeze_parser = commands.add_parser("freeze")
    freeze_parser.add_argument("legacy_file", type=Path)
    freeze_parser.add_argument("operating_file", type=Path)
    score_parser = commands.add_parser("score")
    score_parser.add_argument("forecast_file", type=Path)
    score_parser.add_argument("forecast_sha")
    score_parser.add_argument("outcome_dir", type=Path)
    score_parser.add_argument("archive_sha")
    args = parser.parse_args()
    result = (freeze(args.legacy_file, args.operating_file) if args.mode == "freeze"
              else score(args.forecast_file, args.forecast_sha, args.outcome_dir, args.archive_sha))
    print(json.dumps(result, indent=2))
