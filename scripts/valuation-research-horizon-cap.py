"""Measure how the blend cap affects long-horizon prices and undervaluation calls."""

import argparse
import json
import math
from pathlib import Path
import runpy

HERE = Path(__file__).resolve().parent
CALLS = runpy.run_path(str(HERE / "valuation-research-capital-weighted-calls.py"))
STYLE = runpy.run_path(str(HERE / "valuation-research-broad-adaptive-style.py"))
RANKING = runpy.run_path(str(HERE / "valuation-research-shortlist-ranking.py"))
RANGES, READ, HASH, RESEARCH = (CALLS[key] for key in ("RANGES", "READ", "HASH", "RESEARCH"))
REGISTER = RESEARCH / "fair-value-horizon-cap-registration.json"
RECEIPT = RESEARCH / "fair-value-horizon-cap-receipt.json"
LEAD, GROWTH = "upsideProtected", "growthAtReasonablePrice"
FIXED, CAPPED, SCALED, UNCAPPED = "fixed10", "equalBlendCappedAt40Pct", "benchmarkScaledCap", "leadAndGrowthAverage"
METHODS = (CAPPED, SCALED, UNCAPPED, LEAD, GROWTH, FIXED)


def plan():
    rules = READ(REGISTER)
    return rules, {name: RANGES["verified"](RESEARCH / name, digest) for name, digest in rules["inputs"].items()}


def forecast_point(price, horizon, original, rate, policy):
    lead, growth = original[LEAD], original[GROWTH]
    delta = policy["growthWeight"] * (growth - lead)
    cap = price * policy["adjustmentCapAsShareOfFormationPrice"]
    benchmark = price * (1 + rate) ** horizon
    scaled_cap = cap * (1 + rate) ** horizon
    values = {CAPPED: lead + min(cap, max(-cap, delta)), SCALED: lead + min(scaled_cap, max(-scaled_cap, delta)),
              UNCAPPED: lead + delta, LEAD: lead, GROWTH: growth, FIXED: benchmark}
    for key in (CAPPED, UNCAPPED, FIXED):
        if key in original:
            assert math.isclose(values[key], original[key], rel_tol=1e-12), (key, horizon, values[key], original[key])
    return values


def calls_for_prices(rows, horizon, rate, discount, policy):
    threshold = (1 + rate) ** horizon / (1 - discount)
    return {method: sorted(row["name"] for row in rows if row["forecasts"][method] >= row["price"] * threshold)
            for method in (CAPPED, SCALED, UNCAPPED, LEAD, GROWTH)} | {
        "eligible": len(rows), "ceilingBelowHurdle": sum(row["forecasts"][LEAD] / row["price"]
                                                       + policy["adjustmentCapAsShareOfFormationPrice"] < threshold for row in rows)}


def freeze(formation_root):
    rules, inputs = plan()
    benchmark = inputs["fair-value-undervaluation-registration.json"]
    rate, discount = benchmark["benchmarkRates"][0], benchmark["minimumDiscount"]
    policy = inputs["fair-value-capped-transfer-registration.json"]["candidates"][CAPPED]
    forecasts = {}
    sample = inputs["fair-value-operating-acceleration-registration.json"]
    for name, spec in sample["cohorts"].items():
        pin = spec["files"]["forecast.json"]
        book = RANGES["verified"](formation_root / name / "forecast.json", pin)
        assert book["formation"] == spec["formation"]
        rows = {row["securityId"]: {key: row[key] for key in ("issuerId", "price", "weight")} | {
            "forecasts": {h: forecast_point(row["price"], int(h), point, rate, policy) for h, point in row["forecasts"].items()}}
                for row in book["rows"] if row["eligible"]}
        forecasts[name] = {"formation": book["formation"], "terminal": book["terminal"], "sourceForecastSha256": pin, "rows": rows}
    snapshot = inputs["company-decisions-2026-12-01.json"]
    decision = {}
    for h in (3, 5, 7):
        rows = []
        for company in snapshot["companies"]:
            if not company["healthyGrowth"]:
                continue
            original = company["horizons"][str(h)]["forecasts"]
            price = company["formationPrice"]
            points = {method: original[method]["horizonPrice"] for method in (LEAD, GROWTH)}
            rows.append({"price": price, "weight": company["marketCapitalizationProxy"], "name": company["ticker"],
                         "forecasts": forecast_point(price, h, points, rate, policy)})
        decision[h] = {str(cap): calls_for_prices([row for row in rows if row["weight"] >= cap], h, rate, discount, policy)
                       for cap in (rules["minimumCapitalizationUsd"], 50_000_000_000)}
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "cohorts": forecasts,
            "currentScreen": {"formation": snapshot["formation"], "horizons": decision}}


def current_stress():
    _, inputs = plan()
    snapshot = inputs["company-decisions-2026-12-01.json"]
    policy = inputs["fair-value-capped-transfer-registration.json"]["candidates"][CAPPED]
    horizon, rate, discount = 5, snapshot["benchmarkRates"][0], snapshot["discount"]
    calendar = RESEARCH / "fair-value-market-cape-calendar.json"
    stress = RESEARCH / "fair-value-shortlist-stress-registration.json"
    basis = READ(calendar)["months"][snapshot["formation"][:7]]
    assumptions = READ(stress)["combinedValuationStress"]
    factor = basis["multipliers"][str(horizon)] * ((1 - assumptions["annualValueHaircut"]) /
                                                  (1 + assumptions["additionalAnnualDilution"])) ** horizon
    calls = {method: [] for method in (CAPPED, SCALED)}
    confirmed = {method: [] for method in calls}
    details = {}
    for company in snapshot["companies"]:
        if not company["healthyGrowth"]:
            continue
        subject, price = company["ticker"], company["formationPrice"]
        projections = company["horizons"][str(horizon)]
        forecasts = {name: projections["forecasts"][name]["horizonPrice"] for name in (LEAD, GROWTH)}
        values = forecast_point(price, horizon, forecasts, rate, policy)
        threshold = price * (1 + rate) ** horizon / (1 - discount)
        operating = projections["underwriting"].get("fiveYearGrowthCompressedExit")
        operating_clears = bool(operating and operating["quoteThresholdFor20PctDiscount"] > 0
                                and operating["clearsDiscountAtReportedSalesGrowth"])
        for method in calls:
            if values[method] >= threshold:
                calls[method].append(subject)
                if values[method] * factor >= threshold and operating_clears:
                    confirmed[method].append(subject)
        if values[SCALED] >= threshold > values[CAPPED]:
            entry = (1 - discount) / (1 + rate) ** horizon
            details[subject] = {"marketCapitalization": company["marketCapitalizationProxy"], "snapshotPrice": price,
                                "entryAtScaledCap": values[SCALED] * entry,
                                "entryAtScaledCapUnderCombinedValuationStress": values[SCALED] * factor * entry,
                                "entryAtFiledSalesGrowthAndCompressedMultiple": operating["quoteThresholdFor20PctDiscount"] if operating else None}
    return {"formation": snapshot["formation"], "horizon": horizon, "calls": {key: sorted(names) for key, names in calls.items()},
            "clearsBothExistingStressTests": {key: sorted(names) for key, names in confirmed.items()}, "newCalls": details,
            "sourceSha256": {path.name: HASH(path.read_bytes()) for path in (calendar, stress)}}


def extra_three_year(development, book, sample, cap):
    for name, spec in sample["cohorts"].items():
        early = spec.get("development")
        if not early or early["horizon"] != 3:
            continue
        evidence = RANGES["verified"](development / name / "outcome.json", early["files"]["outcome.json"])
        index = development / name / "sp500.csv"
        assert HASH(index.read_bytes()) == early["files"]["sp500.csv"]
        levels = RANGES["BROAD"]["V"]["market_closes"](index)
        day, terminal = evidence["formation"], evidence["terminal"]
        source = book["cohorts"][name]
        assert (day, source["sourceForecastSha256"], 3) == (source["formation"], evidence["forecastSha256"], evidence["horizon"])
        cases = {case["securityId"]: case for case in evidence["cases"] if case["healthy"]}
        assert cases.keys() == source["rows"].keys()
        rows = [row | {"name": cases[sid]["ticker"] or sid, "forecasts": row["forecasts"]["3"],
                       "observed": cases[sid]["observedPrice"], "indexRatio": levels[terminal] / levels[day]}
                for sid, row in source["rows"].items() if row["weight"] >= cap]
        yield day, rows


def audit(rows, horizon, rate, discount, policy):
    cutoff = (1 + rate) ** horizon / (1 - discount)
    totals = {"knownWinners": 0, "cappedCalls": 0, "onlyUncappedCalls": 0, "belowBothCallHurdles": 0,
              "winnerCeilingBelowHurdle": 0, "knownWinnersRecoveredByScaling": 0}
    changed = []
    for day, group in sorted(rows.items()):
        for row in group:
            threshold = row["price"] * cutoff
            observed, estimates = row["observed"], row["forecasts"]
            capped, scaled, uncapped = (estimates[name] >= threshold for name in (CAPPED, SCALED, UNCAPPED))
            winner = observed is not None and observed > row["price"] * row["indexRatio"] / (1 - discount)
            ceiling = estimates[LEAD] + row["price"] * policy["adjustmentCapAsShareOfFormationPrice"]
            if winner:
                totals["knownWinners"] += 1
                totals["cappedCalls" if capped else "onlyUncappedCalls" if uncapped else "belowBothCallHurdles"] += 1
                totals["winnerCeilingBelowHurdle"] += ceiling < threshold
                totals["knownWinnersRecoveredByScaling"] += scaled and not capped
            if capped != scaled:
                changed.append({"formation": day, "company": row["name"], "scaledCalled": scaled,
                                "knownWinner": winner if observed is not None else None})
    return {"winners": totals, "changedCalls": changed,
            "byFormation": {day: calls_for_prices(group, horizon, rate, discount, policy) for day, group in rows.items()}}


def evaluate(forecast, development, capped, march, january, june, june_audit, older, crisis):
    rules, inputs = plan()
    receipt = READ(RECEIPT)
    book = RANGES["verified"](forecast, receipt["objects"]["forecasts.json"])
    assert book["registrationSha256"] == receipt["registrationSha256"] == HASH(REGISTER.read_bytes())
    ref = inputs["fair-value-undervaluation-registration.json"]
    rank = inputs["fair-value-shortlist-ranking-registration.json"]
    rate, discount = ref["benchmarkRates"][0], ref["minimumDiscount"]
    candidates = inputs["fair-value-capped-transfer-registration.json"]["candidates"]
    policy, cap = candidates[CAPPED], rules["minimumCapitalizationUsd"]
    recent = RANGES["modern_cohorts"](capped, march, rate, cap, candidates)
    modern = {3: {}, 5: {}}
    for window in recent:
        modern[window["horizon"]][window["formation"]] = window["paired"] + window["unresolved"]
    for name, source, archived_audit in (("january-2020", january, None), ("june-2021", june, june_audit)):
        window = CALLS["rehearsal_window"](name, source, 5, rate, cap, candidates, archived_audit)
        assert window["formation"] not in modern[5]
        modern[5][window["formation"]] = window["paired"] + window["unresolved"]
    assert len(modern[5]) == 8
    for day, rows in extra_three_year(development, book, inputs["fair-value-operating-acceleration-registration.json"], cap):
        if len(rows) > len(modern[3].get(day, [])):
            modern[3][day] = rows
    legacy = {window["formation"]: window["paired"] + window["unresolved"]
              for window in RANGES["legacy_cohorts"](older, crisis, rate, cap)}
    scored = {}
    for horizon, periods in (list(modern.items()) + [(7, legacy)]):
        rows = {day: [row | {"issuerId": row.get("issuerId", row["name"]),
                             "forecasts": forecast_point(row["price"], horizon, row["forecasts"], rate, policy)} for row in group]
                for day, group in periods.items()}
        scored[horizon] = {"priceAndCalls": STYLE["report_methods"](rows, METHODS, rate, discount, horizon),
                           "sameSize": RANKING["compare"](rows, METHODS, horizon, rate, discount, rank),
                           "thresholdAudit": audit(rows, horizon, rate, discount, policy)}
    five = scored[5]
    loss = five["priceAndCalls"]["error"]
    counts = five["sameSize"]["methods"]
    advance = all(loss[SCALED][key] < loss[CAPPED][key] for key in ("maePp", "rmsePp")) and counts[SCALED]["hits"] >= counts[CAPPED]["hits"]
    return {"registrationSha256": book["registrationSha256"], "forecastSha256": HASH(forecast.read_bytes()),
            "development": scored, "advanceCandidate": advance}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    actions.add_parser("freeze").add_argument("formations", type=Path)
    actions.add_parser("current-stress")
    score = actions.add_parser("score")
    for label in ("forecasts", "development", "capped", "march", "january", "june", "june_audit", "older", "crisis"):
        score.add_argument(label, type=Path)
    args = parser.parse_args()
    if args.action == "freeze":
        result = freeze(args.formations)
    elif args.action == "current-stress":
        result = current_stress()
    else:
        result = evaluate(args.forecasts, args.development, args.capped, args.march, args.january, args.june,
                          args.june_audit, args.older, args.crisis)
    print(json.dumps(result, indent=2, sort_keys=True, allow_nan=False))
