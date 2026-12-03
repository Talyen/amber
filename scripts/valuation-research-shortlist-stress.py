"""Freeze and replay the operating-company shortlist stress tests."""

import argparse
from datetime import datetime, timezone
import json
import math
from pathlib import Path
import runpy

HERE = Path(__file__).resolve().parent
STYLE = runpy.run_path(str(HERE / "valuation-research-broad-adaptive-style.py"))
RANKING = runpy.run_path(str(HERE / "valuation-research-shortlist-ranking.py"))
UNDERWRITING = runpy.run_path(str(HERE / "valuation-research-shortlist-underwriting.py"))
ENGINE, READ, HASH, RESEARCH = (STYLE[key] for key in ("ENGINE", "READ", "HASH", "RESEARCH"))
VERIFIED = STYLE["RANGES"]["verified"]
REGISTER = RESEARCH / "fair-value-shortlist-stress-registration.json"
RECEIPT = RESEARCH / "fair-value-shortlist-stress-receipt.json"
BASE = "equalBlendCappedAt40Pct"
COMBINED = "combinedValuationStress"
REPORTED = "combinedAndReportedSales"
FADED = "combinedAndFadedSales"
METHODS = (BASE, COMBINED, REPORTED, FADED)


def plan():
    rules = READ(REGISTER)
    inputs = {name: VERIFIED(RESEARCH / name, digest) for name, digest in rules["inputs"].items()}
    return rules, inputs


def estimates(base, financials, facts, prices, rules, inputs):
    day, horizon = base["formation"], rules["horizon"]
    h = str(horizon)
    params = STYLE["registered_rules"](inputs["fair-value-broad-adaptive-style-registration.json"])
    book, originals = STYLE["operating_valuation_book"](base, financials, facts, params)
    benchmark = inputs["fair-value-undervaluation-registration.json"]
    settings = rules["combinedValuationStress"]
    market = inputs["fair-value-market-cape-transfer-freeze.json"]["marketByDate"][day]["multipliers"][h]
    haircut = ((1 - settings["annualValueHaircut"]) / (1 + settings["additionalAnnualDilution"])) ** horizon
    fade = inputs["fair-value-durable-earnings-registration.json"]
    mature, persistence = math.log1p(fade["longRunSalesGrowth"]), 0.5 ** (1 / fade["salesHalfLifeYears"])
    scenario = {"horizons": [horizon], "compression": settings["exitMultipleCompression"],
                "threshold": benchmark["minimumDiscount"]}
    result = {}
    for row in book["rows"]:
        if not row["eligible"]:
            continue
        sid = row["securityId"]
        price = prices[sid]
        assert all(price[key] == row[key] for key in ("issuerId", "price", "weight"))
        target = price["forecasts"][h][BASE]
        stress = min(target, target * market * haircut)
        operating = faded = None
        if (annual := UNDERWRITING["annual_rates"](row["annualRecords"], rules["requiredStartingOperatingYears"])) and (
                min(item["operatingIncome"] for item in annual[:3]) > 0):
            facts_row = row | {"facts": originals[row["issuerId"]]["facts"]}
            assumptions, projections, _ = UNDERWRITING["operating_scenarios"](facts_row, book["medianMultiple"], scenario)
            test = projections[h]["exitCases"].get("fiveYearGrowthCompressedExit")
            if test:
                operating = test["sensitivityValueFromReportedSalesGrowth"]
                starting = math.log1p(assumptions["historicalFiveYearRevenueGrowth"])
                growth_difference = sum((mature + (starting - mature) * persistence ** year - starting)
                                        for year in range(horizon))
                faded = operating * math.exp(growth_difference)
        result[sid] = {"issuerId": row["issuerId"], "price": row["price"], "weight": row["weight"],
                       "reportedSalesValue": operating, "fadedSalesValue": faded,
                       "forecasts": {
                           BASE: target,
                           COMBINED: stress,
                           REPORTED: min(stress, operating) if operating is not None else 0.0,
                           FADED: min(stress, faded) if faded is not None else 0.0,
                       }}
    assert result.keys() == prices.keys()
    return result


def freeze(roots, december, facts_root, forward_path):
    rules, inputs = plan()
    historical = inputs["fair-value-broad-adaptive-style-registration.json"]
    historical_receipt = inputs["fair-value-broad-adaptive-style-receipt.json"]
    source = VERIFIED(roots / "style-forecasts.json", historical_receipt["objects"]["style-forecasts.json"])
    facts = STYLE["read_facts"](facts_root, historical["sourceFiles"])
    windows = {}
    for label, spec in historical["cohorts"].items():
        day = spec["formation"]
        base, accounts = (VERIFIED(roots / label / name, spec["files"][name]) for name in ("forecast.json", "financials.json"))
        windows[day] = estimates(base, accounts, facts, source["cohorts"][label]["rows"], rules, inputs)
    style = inputs["fair-value-forward-style-registration.json"]
    style_receipt = inputs["fair-value-forward-style-receipt.json"]
    forward_data = VERIFIED(forward_path, style_receipt["objects"]["forward-styles.json"])
    day = "2021-12-31"
    entry = style["registeredEvaluations"][day]
    assert entry["horizon"] == rules["horizon"]
    base = VERIFIED(december / "forecast.json", entry["originalForecastSha256"])
    accounts = VERIFIED(december / "financials.json", entry["financialsSha256"])
    forward_facts = STYLE["read_facts"](facts_root, style["decemberSourceFiles"])
    forward_rows = estimates(base, accounts, forward_facts, forward_data["evaluations"][day]["rows"], rules, inputs)
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "development": windows,
            "forward": {"formation": day, "terminal": entry["terminal"], "horizon": entry["horizon"],
                        "terminalCloseUtc": entry["terminalCloseUtc"], "rows": forward_rows}}


def joined(market_rows, frozen_rows):
    assert {row["securityId"] for row in market_rows} == frozen_rows.keys()
    rows = []
    for market in market_rows:
        candidate = frozen_rows[market["securityId"]]
        assert all(candidate[key] == market[key] for key in ("issuerId", "price", "weight"))
        assert math.isclose(candidate["forecasts"][BASE], market["forecasts"][BASE], rel_tol=1e-12)
        rows.append(market | candidate)
    return rows


def rate_and_discount(inputs):
    benchmark = inputs["fair-value-undervaluation-registration.json"]
    return benchmark["benchmarkRates"][0], benchmark["minimumDiscount"]


def coverage(windows, rules, inputs, *, with_outcomes):
    h = rules["horizon"]
    rate, discount = rate_and_discount(inputs)
    minimum_ratio = (1 + rate) ** h / (1 - discount)
    rank = inputs["fair-value-shortlist-ranking-registration.json"]
    report = {}
    for limit in rules["capitalizationCutsUsd"]:
        eligible = {day: [row for row in rows if row["weight"] >= limit] for day, rows in windows.items()}
        comparable = {day: [row for row in rows if row["reportedSalesValue"] is not None] for day, rows in eligible.items()}
        counts = {day: {"eligible": len(rows), "availableOperatingHistories": len(comparable[day]),
                        "called": {method: sum(row["forecasts"][method] >= row["price"] * minimum_ratio for row in rows)
                                   for method in METHODS}} for day, rows in eligible.items()}
        details = {"coverage": counts}
        if with_outcomes:
            for label, group in (("allEligible", eligible), ("supportedOperatingHistories", comparable)):
                details[label] = {
                    "capitalWeightedCalls": ENGINE["capital_weighted_calls"](list(group.values()), METHODS, h, rate, discount),
                    "fixedThresholdCounts": {method: fixed_counts(group, method, h, rate, discount) for method in METHODS},
                    "sameSizeComparisons": {method: RANKING["compare"](group, [method, BASE], h, rate, discount,
                                                                       rank | {"referenceMethod": method})
                                            for method in METHODS[1:]},
                }
            details["exploratoryOrderingAmongSupportedBaseCalls"] = ordering(comparable, h, rate, discount, minimum_ratio)
        report[str(limit)] = details
    return report


def ordering(windows, horizon, rate, discount, minimum_ratio):
    methods = (BASE, "reportedSalesValue", "fadedSalesValue")
    per_formation = {}
    for day, rows in windows.items():
        matched = [row | {"forecasts": {BASE: row["forecasts"][BASE], **{method: row[method] for method in methods[1:]}}}
                   for row in rows if row["observed"] is not None and row["forecasts"][BASE] >= row["price"] * minimum_ratio]
        result = ENGINE["qualification"](matched, methods, horizon, rate, discount)
        per_formation[day] = {"matched": len(matched), "winners": result["winners"], "byModel": result["byModel"]}
    pairs = sum(result["byModel"][BASE]["winnerPairs"] for result in per_formation.values())
    correct = {method: sum(result["byModel"][method]["correctOrder"] for result in per_formation.values()) for method in methods}
    return {"winnerPairs": pairs, "orderedCorrectly": correct, "formations": per_formation}


def fixed_counts(windows, method, horizon, rate, discount):
    needed = (1 + rate) ** horizon / (1 - discount)
    rows = [row for group in windows.values() for row in group if row["forecasts"][method] >= row["price"] * needed]
    hits = sum(row["observed"] is not None and row["observed"] > row["price"] * row["indexRatio"] / (1 - discount)
               for row in rows)
    unresolved = sum(row["observed"] is None for row in rows)
    return {"calls": len(rows), "hits": hits, "unresolved": unresolved,
            "precisionBounds": [hits / len(rows), (hits + unresolved) / len(rows)] if rows else None}


def review(path, registration, rows, *, with_outcomes=False):
    rules, inputs = plan()
    receipt = READ(RECEIPT)
    assert receipt["registrationSha256"] == HASH(REGISTER.read_bytes())
    source = VERIFIED(path, receipt["objects"]["stress-forecasts.json"])
    assert source["registrationSha256"] == receipt["registrationSha256"]
    entry = source["forward"]
    assert (entry["formation"], entry["terminal"], entry["horizon"], entry["terminalCloseUtc"]) == (
        registration["formation"], registration["terminal"], registration["scoreHorizon"], registration["terminalCloseUtc"])
    close = datetime.fromisoformat(entry["terminalCloseUtc"])
    assert datetime.fromisoformat(receipt["frozenAtUtc"]) < close
    if with_outcomes:
        assert datetime.now(timezone.utc) > close
    detail = joined(rows, entry["rows"])
    return {"forecastSha256": receipt["objects"]["stress-forecasts.json"],
            "caps": coverage({entry["formation"]: detail}, rules, inputs, with_outcomes=with_outcomes)}


def replay(path, roots):
    rules, inputs = plan()
    receipt = READ(RECEIPT)
    frozen = VERIFIED(path, receipt["objects"]["stress-forecasts.json"])
    assert frozen["registrationSha256"] == receipt["registrationSha256"] == HASH(REGISTER.read_bytes())
    audited = inputs["fair-value-broad-adaptive-style-receipt.json"]
    style = VERIFIED(roots / "style-forecasts.json", audited["objects"]["style-forecasts.json"])
    source = STYLE["join_outcomes"](roots, style, inputs["fair-value-broad-adaptive-style-registration.json"])
    windows = {}
    for label, rows in source.items():
        entry = style["cohorts"][label]
        day = entry["formation"]
        securities = {row["issuerId"]: sid for sid, row in entry["rows"].items()}
        assert len(securities) == len(rows)
        matched = [row | {"securityId": securities[row["issuerId"]]} for row in rows]
        windows[day] = joined(matched, frozen["development"][day])
    return {"formationCount": len(windows), "forecastSha256": HASH(path.read_bytes()),
            "caps": coverage(windows, rules, inputs, with_outcomes=True)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    before = actions.add_parser("freeze")
    for name in ("roots", "december", "facts_root", "forward_path"):
        before.add_argument(name, type=Path)
    after = actions.add_parser("replay")
    for name in ("path", "roots"):
        after.add_argument(name, type=Path)
    values = vars(parser.parse_args())
    action = values.pop("action")
    report = (freeze if action == "freeze" else replay)(**values)
    print(json.dumps(report, indent=2, sort_keys=True, allow_nan=False))
