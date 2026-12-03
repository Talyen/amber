"""Recheck frozen company calls using cash-reinvested five-year stock outcomes."""

import argparse
import json
import math
from pathlib import Path
import runpy


HERE = Path(__file__).resolve().parent
STYLE = runpy.run_path(str(HERE / "valuation-research-broad-adaptive-style.py"))
RANKING = runpy.run_path(str(HERE / "valuation-research-shortlist-ranking.py"))
SESSION = runpy.run_path(str(HERE / "valuation-research-historical-chart.py"))["session"]
RANGES, HASH, READ, RESEARCH = (STYLE[key] for key in ("RANGES", "HASH", "READ", "RESEARCH"))
VERIFY = RANGES["verified"]
REGISTER = RESEARCH / "fair-value-company-wealth-sensitivity-registration.json"


def events(chart, kind, start, end):
    selected = {}
    for event in chart.get("events", {}).get(kind, {}).values():
        day = SESSION(event["date"])
        if start < day <= end:
            if day in selected:
                raise ValueError("duplicate-event-session")
            selected[day] = event
    return selected


def usable(value):
    return value is not None and math.isfinite(value) and value > 0


def close_ratios(document, symbol, start, end, asset_type):
    result = document["chart"]
    chart, = result["result"]
    meta = chart["meta"]
    if result["error"] or (meta["symbol"], meta["instrumentType"], meta["currency"],
                           meta["exchangeTimezoneName"], meta["dataGranularity"]) != (
            symbol, asset_type, "USD", "America/New_York", "1d"):
        raise ValueError("unexpected-market-series")
    quote, = chart["indicators"]["quote"]
    adjusted, = chart["indicators"]["adjclose"]
    quotes = {SESSION(t): (price, adjusted_price) for t, price, adjusted_price in
              zip(chart["timestamp"], quote["close"], adjusted["adjclose"], strict=True)}
    if len(quotes) != len(chart["timestamp"]) or any(
            day not in quotes or not all(map(usable, quotes[day])) for day in (start, end)):
        raise ValueError("missing-exact-closes")
    for kind in chart.get("events", {}):
        if kind not in ("dividends", "splits") and events(chart, kind, start, end):
            raise ValueError("unsupported-noncash-event")
    splits = {day: split["numerator"] / split["denominator"]
              for day, split in events(chart, "splits", start, end).items()}
    cash = events(chart, "dividends", start, end)
    if any(not usable(item["amount"]) or day not in quotes or not usable(quotes[day][0])
           for day, item in cash.items()):
        raise ValueError("unverified-ex-date-close")
    reinvest = math.prod(1 + item["amount"] / quotes[day][0] for day, item in sorted(cash.items()))
    ratio = quotes[end][0] / quotes[start][0]
    adjusted_ratio = quotes[end][1] / quotes[start][1]
    return {"priceRatio": ratio, "adjustedRatio": adjusted_ratio, "cashFactor": reinvest,
            "cashEvents": len(cash), "splits": splits}


def benchmark(index, fund, start, end, tolerances):
    published = close_ratios(index, "^SP500TR", start, end, "INDEX")
    reconstructed = close_ratios(fund, "SPY", start, end, "ETF")
    fund_ratio = reconstructed["priceRatio"] * reconstructed["cashFactor"]
    assert not published["cashEvents"] and not published["splits"]
    assert not reconstructed["splits"] and reconstructed["cashEvents"] > 0
    assert abs(fund_ratio / reconstructed["adjustedRatio"] - 1) <= tolerances["adjustedChartDifference"]
    assert abs(fund_ratio / published["priceRatio"] - 1) <= tolerances["fundTrackingDifference"]
    return published["priceRatio"], fund_ratio


def wealth_row(row, case, market, sources, start, end, tolerances):
    if row["observed"] is None:
        return {"status": "unverified-original-price"}
    ticker = row["name"]
    assert case["ticker"] == ticker and case["observedPrice"] == row["observed"] and case["status"] == "priced"
    filename = ticker + ".json"
    if filename not in sources:
        return {"status": "missing-archived-daily-chart"}
    document = VERIFY(market / filename, sources[filename]["sha256"])
    try:
        data = close_ratios(document, ticker, start, end, "EQUITY")
    except ValueError as error:
        return {"status": str(error)}
    ratio = row["observed"] / row["price"]
    if data["splits"] != case["confirmedSplits"]:
        return {"status": "split-history-differs"}
    if abs(data["priceRatio"] / ratio - 1) > tolerances["chartPriceDifference"]:
        return {"status": "original-price-ratio-differs"}
    if abs(data["priceRatio"] * data["cashFactor"] / data["adjustedRatio"] - 1) > tolerances["adjustedChartDifference"]:
        return {"status": "cash-reinvestment-differs"}
    return {"status": "reconstructed", "priceRatio": ratio, "reinvestedRatio": ratio * data["cashFactor"],
            "cashEvents": data["cashEvents"]}


def report(pairs, rules, ranking):
    horizon, rate, discount = (rules[key] for key in ("horizon", "referenceRate", "discount"))
    methods = rules["methods"]
    both = {label: {day: [row[label] for row in rows] for day, rows in pairs.items()} for label in ("price", "wealth")}
    comparisons = {}
    for label, group in both.items():
        metrics = {}
        for basis in (0, discount):
            calls = {name: {"calls": 0, "hits": 0, "missingCalls": 0} for name in methods}
            winners = 0
            for rows in group.values():
                for row in rows:
                    actual = row["observed"]
                    winner = actual is not None and actual > row["price"] * row["indexRatio"] / (1 - basis)
                    winners += winner
                    for method in methods:
                        if row["forecasts"][method] >= row["price"] * (1 + rate) ** horizon / (1 - discount):
                            calls[method]["calls"] += actual is not None
                            calls[method]["hits"] += winner
                            calls[method]["missingCalls"] += actual is None
            metrics[str(basis)] = {"winners": winners, "methods": calls}
        comparisons[label] = {"calls": metrics, "equalSizeShortlists": RANKING["compare"](
            group, methods, horizon, rate, discount, ranking)}
    price_to_wealth = {"benchmarkParity": [], "majorOutperformance": []}
    thresholds = {"benchmarkParity": 1, "majorOutperformance": 1 / (1 - discount)}
    for day, rows in pairs.items():
        for row in rows:
            price, wealth = row["price"], row["wealth"]
            if wealth["observed"] is None:
                continue
            a, b = [item["observed"] / item["price"] / item["indexRatio"] for item in (price, wealth)]
            for label, limit in thresholds.items():
                if (a > limit) != (b > limit):
                    price_to_wealth[label].append({"formation": day, "ticker": price["name"], "priceRelativeToIndex": a,
                                                  "wealthRelativeToIndex": b, "cashEvents": row["evidence"]["cashEvents"]})
    return {"comparison": comparisons, "changedClassifications": price_to_wealth}


def run(adaptive, forecasts, january, march, june, benchmarks):
    rules = READ(REGISTER)
    pinned = {name: VERIFY(RESEARCH / name, pin) for name, pin in rules["registrationInputs"].items()}
    source_rules = pinned["fair-value-broad-adaptive-style-registration.json"]
    freeze = VERIFY(forecasts, pinned["fair-value-broad-adaptive-style-receipt.json"]["objects"]["style-forecasts.json"])
    assert freeze["registrationSha256"] == rules["registrationInputs"]["fair-value-broad-adaptive-style-registration.json"]
    rows = STYLE["join_outcomes"](adaptive, freeze, source_rules)
    index, fund = [VERIFY(benchmarks / (spec["symbol"] + ".json"), spec["sha256"]) for spec in rules["benchmark"].values()]
    groups, evidence = {}, {}
    for name, root in (("january-2020", january), ("march-2020", march), ("june-2021", june)):
        outcome = VERIFY(adaptive / name / "outcome.json", source_rules["cohorts"][name]["files"]["outcome.json"])
        source_pin = (outcome.get("marketInputManifestSha256")
                      or pinned["fair-value-broad-june-2021-five-year-rehearsal.json"]["marketInputManifestSha256"])
        market = root / "market"
        sources = VERIFY(market / "source-manifest.json", source_pin)["sources"]
        cases = {case["ticker"] or case["securityId"]: case for case in outcome["cases"] if case["healthy"]}
        assert len(cases) == len(rows[name])
        start, end = outcome["formation"], outcome["terminal"]
        index_ratio, fund_ratio = benchmark(index, fund, start, end, rules["tolerances"])
        evidence[start] = {"terminal": end, "indexWealthRatio": index_ratio, "spyWealthRatio": fund_ratio}
        result = []
        for row in rows[name]:
            proof = wealth_row(row, cases[row["name"]], market, sources, start, end, rules["tolerances"])
            verified = proof["status"] == "reconstructed"
            result.append({"evidence": proof, "price": row | {"observed": row["observed"] if verified else None},
                           "wealth": row | {"observed": row["price"] * proof["reinvestedRatio"] if verified else None,
                                            "indexRatio": index_ratio}})
        groups[start] = result
    cuts = {}
    for cap in rules["capitalizationCuts"]:
        filter_rows = {day: [row for row in records if row["price"]["weight"] >= cap] for day, records in groups.items()}
        results = report(filter_rows, rules, pinned["fair-value-shortlist-ranking-registration.json"])
        results["sourcesByFormation"] = {day: [{"ticker": row["price"]["name"], **row["evidence"]} for row in selected]
                                         for day, selected in filter_rows.items()}
        cuts[str(cap)] = results
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "benchmarks": evidence, "capitalizationCuts": cuts}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("adaptive", "forecasts", "january", "march", "june", "benchmarks"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    print(json.dumps(run(**vars(args)), sort_keys=True, indent=2, allow_nan=False))
