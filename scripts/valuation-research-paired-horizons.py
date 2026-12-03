"""Compare multiple horizons on the same original operating-company forecasts."""

import argparse
from collections import defaultdict
import json
from pathlib import Path
import re
import runpy


HERE = Path(__file__).resolve().parent
COMPARE = runpy.run_path(str(HERE / "valuation-research-operating-model-comparison.py"))
OLD = runpy.run_path(str(HERE / "valuation-research-september-2003-score.py"))
RANGES, READ, HASH, RESEARCH = (COMPARE[k] for k in ("RANGES", "READ", "HASH", "RESEARCH"))
VERIFY = RANGES["verified"]
CAPS = RANGES["CAPS"]
REGISTER = RESEARCH / "fair-value-paired-horizons-registration.json"
COMMON = ("fixed8", "fixed10", "upsideProtected")
BLEND = "equalBlendCappedAt40Pct"
MODERN = (*COMMON, "growthAtReasonablePrice", BLEND)
ANCHORED = ("threeYearLeadThenFixed10", "threeYearLeadThenBlendGrowth")


def metrics(windows, methods):
    return COMPARE["pool"]([COMPARE["losses"](rows, methods) for rows in windows], methods)


def remove_largest(rows):
    largest = max(rows, key=lambda row: row["weight"])
    return [row for row in rows if row is not largest]


def modern(capped, rules):
    cfg = VERIFY(CAPS["REGISTER"], rules["modernForecastDefinitionSha256"])
    inputs = {name: VERIFY(capped / name, digest) for name, digest in cfg["inputs"].items() if name.endswith(".json")}
    index_path = capped / "sp500.csv"
    assert HASH(index_path.read_bytes()) == cfg["inputs"][index_path.name]
    index = RANGES["BROAD"]["V"]["market_closes"](index_path)
    prices, earnings, frozen = (inputs[f"independent-formation-{name}.json"] for name in ("prices", "earnings", "forecasts"))
    forecasts, historical, tails, year_five = defaultdict(dict), defaultdict(list), [], []
    periods = rules["modernHorizonYears"]
    for horizon in periods:
        for day, end, rows, marks in CAPS["transferred"](prices, earnings, frozen,
                cfg | {"horizon": horizon, "extraFormations": list(earnings["cohorts"])}):
            values = RANGES["cohort_values"](rows, marks, horizon, index[end] / index[day],
                                             rules["referenceAnnualPriceGrowth"], rules["capitalizationMinimumUsd"],
                                             cfg["candidates"])
            forecasts[day][horizon] = (end, {row["securityId"]: row for row in values})
    details = []
    for day, pair in sorted(forecasts.items()):
        if set(pair) != set(periods):
            continue
        results_by_year = [pair[h][1] for h in periods]
        assert results_by_year[0].keys() == results_by_year[1].keys()
        verified = []
        for sid, early in results_by_year[0].items():
            late = results_by_year[1][sid]
            assert all(early[key] == late[key] for key in ("price", "issuerId", "weight"))
            if early["observed"] is not None and late["observed"] is not None:
                verified.append((early, late))
        assert verified
        rows_by_year = [list(rows) for rows in zip(*verified, strict=True)]
        for h, rows in zip(periods, rows_by_year, strict=True):
            historical[h].append(rows)
        reanchored, extended = [], []
        for early, late in verified:
            ratios = {method: late["forecasts"][method] / early["forecasts"][method] for method in MODERN}
            reanchored.append(late | {"forecasts": {method: early["observed"] * ratio for method, ratio in ratios.items()}})
            lead = early["forecasts"]["upsideProtected"]
            extended.append(late | {"forecasts": late["forecasts"] | dict(
                zip(ANCHORED, (lead * ratios["fixed10"], lead * ratios[BLEND]), strict=True))})
        tails.append(reanchored)
        year_five.append(extended)
        details.append({"formation": day, "terminalSessions": {h: pair[h][0] for h in periods},
                        "eligible": len(results_by_year[0]), "matched": len(verified),
                        "matchedCapitalShare": sum(row[0]["weight"] for row in verified)
                        / sum(row["weight"] for row in results_by_year[0].values()),
                        "companyCalls": {h: COMPARE["qualification"](
                            extended if h == 5 else rows_by_year[0], MODERN + (ANCHORED if h == 5 else ()), h,
                            rules["referenceAnnualPriceGrowth"], rules["minimumDiscount"]) for h in periods}})
    return {"formations": details, "distinctIssuers": len({row["issuerId"] for rows in year_five for row in rows}),
            "scoresByHorizon": {h: metrics(windows, MODERN) for h, windows in historical.items()},
            "yearFiveExtensions": metrics(year_five, MODERN + ANCHORED),
            "yearFiveWithoutLargestEachDate": metrics([remove_largest(rows) for rows in year_five], MODERN + ANCHORED),
            "afterObservedYearThree": metrics(tails, MODERN)}


def vanguard_marks(path):
    document = path.read_text(encoding="latin-1")
    header = re.search(r"Vanguard 500 Index\s*<BR>\s*Schedule of Investments\s*<BR>\s*September 30, 2006", document, re.I)
    assert header
    body = re.split(r"Total Common Stocks", document[header.end():], maxsplit=1, flags=re.I)[0]
    source = OLD["FORMATION"]
    positions = {}
    for row in source["ROW"].findall(body):
        cells = [item for item in map(source["clean"], source["CELL"].findall(row)) if item and item != "$"]
        if len(cells) == 3 and all(re.fullmatch(r"[\d,]+", cell) for cell in cells[1:]):
            name, shares, thousands = cells
            key = source["name_key"](name)
            price = source["fund_price"](int(shares.replace(",", "")), 1000 * int(thousands.replace(",", "")))
            assert key not in positions or positions[key] == price, name
            positions[key] = price
    assert 480 <= len(positions) <= 515, len(positions)
    return positions


def older(marks, charts, forecasts, rules):
    for name, source in rules["sources"].items():
        assert HASH((marks / name).read_bytes()) == source["sha256"], name
    forecasts = VERIFY(forecasts, rules["operatingForecastSha256"])["formations"][rules["formation"]]
    by_issuer = {row["issuerId"]: row for row in forecasts}
    five = VERIFY(RESEARCH / "fair-value-september-2003-five-year-scorecard.json", rules["fiveYearScoreSha256"])
    seven = VERIFY(RESEARCH / "fair-value-september-2003-seven-year-score.json", rules["sevenYearScoreSha256"])
    recorded = {row["ticker"]: row for row in seven["paired"]}
    source, charts_check = OLD["FORMATION"], OLD["INTERIM"]
    funds = ({source["name_key"](name): source["fund_price"](shares, value)
              for name, shares, value in source["spy_positions"](marks / "spy-2006.htm", 2006)},
             vanguard_marks(marks / "vanguard-2006.htm"))
    charts_check["verify_notice"](marks / "ups-2006.htm", "Class B common stock is listed on the New York Stock Exchange", "71.94")
    samples, rows = defaultdict(list), []
    models = (*COMMON, "pricedGrowth")
    for row in five["rows"]:
        if (row["revenueGrowth"] or 0) <= 0:
            continue
        ticker = row["ticker"]
        future = recorded.get(ticker)
        entry = {"ticker": ticker, "weight": row["weight"], "price": row["formationClose"],
                 "observed": {"3": None, "5": row["actual"], "7": future["actual"] if future else None}}
        if row["actual"] is None or not future:
            rows.append(entry | {"reason": "Missing original five- or seven-year mark"})
            continue
        frozen = by_issuer[row["issuerId"]]
        assert (ticker, entry["price"], entry["weight"]) == (frozen["ticker"], frozen["price"], frozen["weight"])
        assert all(frozen["forecasts"]["5"][m] == row["forecasts"][m] for m in models)
        assert all(frozen["forecasts"]["7"][m] == future["forecasts"][m] for m in models if m in future["forecasts"])
        needed_sources = [ticker + ".json", *(item[2] for item in OLD["SPLITS"].get(ticker, []))]
        for name in needed_sources:
            assert HASH((charts / name).read_bytes()) == seven["sources"][name]["sha256"]
        key = source["name_key"](row["name"])
        alias = {"PG": "theproctergambleco", "KO": "thecocacolaco", "UPS": "unitedparcelserviceinc"}.get(ticker, key)
        terminal_marks = [{ticker: funds[0].get(key)}, {ticker: funds[1].get(alias)}]
        def price(tolerance):
            return charts_check["original_share_price"](row | {"securityId": ticker}, charts, rules["formation"],
                rules["thirdYearClose"], terminal_marks, splits=OLD["SPLITS"], distributions={}, other={},
                formation_close_tolerance=tolerance)
        actual, factor, reason = price(0.015)
        strict = actual is not None
        if actual is None and ticker in OLD["SPLIT_HISTORIES"]:
            notice, *tokens = OLD["SPLIT_HISTORIES"][ticker]
            assert HASH((charts / notice).read_bytes()) == seven["sources"][notice]["sha256"]
            charts_check["verify_notice"](charts / notice, *tokens)
            actual, factor, reason = price(0.10)
        entry["observed"]["3"] = actual
        rows.append(entry | {"splitFactor": factor, "strictThreeYearChartAgreement": strict, "reason": reason})
        if actual is not None:
            for h, assessed in entry["observed"].items():
                samples[h].append(entry | {"observed": assessed, "forecasts": frozen["forecasts"][h]})
    paired = samples["3"]
    assert paired
    return {"formation": rules["formation"], "terminalSessions": {"3": rules["thirdYearClose"], "5": five["terminal"],
            "7": seven["terminal"]}, "eligible": len(rows), "matched": len(paired),
            "matchedFormationWeightShare": sum(row["weight"] for row in paired) / sum(row["weight"] for row in rows),
            "scoresByHorizon": {h: metrics([cases], models) for h, cases in sorted(samples.items())}, "companies": rows}


def run(capped, marks, charts, forecasts):
    rules = READ(REGISTER)
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "modern": modern(capped, rules),
            "older": older(marks, charts, forecasts, rules["older"])}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("capped", "marks", "charts", "forecasts"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    print(json.dumps(run(**vars(args)), indent=2, sort_keys=True, allow_nan=False))
