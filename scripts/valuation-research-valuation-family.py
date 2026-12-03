"""Compare and freeze combinations of economic valuation families."""

import argparse
from collections import Counter
from datetime import datetime
import json
import math
from pathlib import Path
import runpy
from statistics import median


HERE = Path(__file__).resolve().parent
STYLE = runpy.run_path(str(HERE / "valuation-research-broad-adaptive-style.py"))
RANKING = runpy.run_path(str(HERE / "valuation-research-shortlist-ranking.py"))
RANGES, READ, HASH, RESEARCH = (STYLE[key] for key in ("RANGES", "READ", "HASH", "RESEARCH"))
REGISTRATION = RESEARCH / "fair-value-valuation-family-registration.json"
RECEIPT = RESEARCH / "fair-value-valuation-family-receipt.json"
CAPPED = "equalBlendCappedAt40Pct"
MEDIAN = "familyMedian"
AGREEMENT = "twoFamilyAgreement"


def plan():
    rules = READ(REGISTRATION)
    inputs = {name: RANGES["verified"](RESEARCH / name, digest)
              for name, digest in rules["registrationInputs"].items()}
    return rules, inputs


def estimates(forecasts, rules):
    families = {}
    for name, methods in rules["families"].items():
        values = [value for method in methods if (value := forecasts.get(method)) is not None
                  and math.isfinite(value) and value > 0]
        if values:
            families[name] = median(values)
    ordered = sorted(families.values())
    if len(ordered) >= rules["minimumFamilies"]:
        return {MEDIAN: median(ordered), AGREEMENT: ordered[-2], "families": families}
    return {MEDIAN: forecasts[CAPPED], AGREEMENT: forecasts["fixed10"], "families": families}


def measured(windows, horizon, rules, rank_rules):
    rate, discount = rules["referenceRate"], rules["discount"]
    controls = [*rules["comparisonMethods"], MEDIAN]
    methods = [*controls, AGREEMENT]
    limits = {}
    for cap in rules["capitalizationCuts"]:
        universe = {}
        for day, source in windows.items():
            rows = []
            for row in source:
                if row["weight"] < cap:
                    continue
                values = estimates(row["forecasts"], rules)
                rows.append(row | {"families": len(values["families"]),
                                   "forecasts": row["forecasts"] | {key: values[key] for key in (MEDIAN, AGREEMENT)}})
            universe[day] = rows
        matched_families = {day: [row for row in rows if row["families"] >= rules["minimumFamilies"]]
                            for day, rows in universe.items()}
        full = STYLE["report_methods"](universe, controls, rate, discount, horizon)
        supported = STYLE["report_methods"](matched_families, methods, rate, discount, horizon)
        ranking_methods = [CAPPED, "growthAtReasonablePrice", "adaptive", "equalBlend", MEDIAN, AGREEMENT]
        calls = {}
        for day, group in universe.items():
            observed = [row for row in group if row["observed"] is not None]
            calls[day] = STYLE["ENGINE"]["qualification"](observed, methods, horizon, rate, discount)
        limits[str(cap)] = {"completeComparison": full, "withTwoOrMoreFamilies": supported,
                            "correctCallsByDate": calls,
                            "familyCounts": {day: dict(Counter(row["families"] for row in rows))
                                             for day, rows in universe.items()},
                            "equalSizeShortlists": RANKING["compare"](universe, ranking_methods, horizon,
                                                                     rate, discount, rank_rules)}
    return limits


def forward_entry(forecasts, horizon, close, rules):
    values = {sid: estimates(row, rules) for sid, row in forecasts.items()}
    encoded = json.dumps(values, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()
    return {"forecastSha256": HASH(encoded), "familyCounts": dict(Counter(str(len(row["families"])) for row in values.values())),
            "horizon": horizon, "terminalCloseUtc": close, "companies": len(values)}


def frozen_forward(forecast_file, rules, inputs, frozen_at):
    receipts = inputs["fair-value-forward-style-receipt.json"]
    spec = inputs["fair-value-forward-style-registration.json"]
    book = RANGES["verified"](forecast_file, receipts["objects"]["forward-styles.json"])
    assert book["registrationSha256"] == receipts["registrationSha256"]
    result = {}
    for day, cohort in book["evaluations"].items():
        expected = spec["registeredEvaluations"][day]
        assert all(cohort[key] == value for key, value in expected.items())
        assert datetime.fromisoformat(receipts["frozenAtUtc"]) <= datetime.fromisoformat(frozen_at) < (
            datetime.fromisoformat(cohort["terminalCloseUtc"]))
        horizon = cohort["horizon"]
        forecasts = {sid: row["forecasts"][str(horizon)] for sid, row in cohort["rows"].items()}
        result[day] = forward_entry(forecasts, horizon, cohort["terminalCloseUtc"], rules)
    return result


def review_forward(rows, registration, source, rules):
    receipt = READ(RECEIPT)
    assert receipt["registrationSha256"] == HASH(REGISTRATION.read_bytes())
    assert receipt["sourceForwardForecastSha256"] == source["objects"]["forward-styles.json"]
    assert datetime.fromisoformat(source["frozenAtUtc"]) <= datetime.fromisoformat(receipt["frozenAtUtc"]) < (
        datetime.fromisoformat(registration["terminalCloseUtc"]))
    forecasts = {row["securityId"]: row["forecasts"] for row in rows}
    assert len(forecasts) == len(rows)
    evidence = forward_entry(forecasts, registration["scoreHorizon"], registration["terminalCloseUtc"], rules)
    assert evidence == receipt["forward"][registration["formation"]]
    return evidence


def current_snapshot(snapshot, cap_rules, rules):
    output = {}
    for horizon in ("3", "5", "7"):
        selections = {CAPPED: [], MEDIAN: [], AGREEMENT: []}
        coverage = Counter()
        for row in snapshot["companies"]:
            if not row["healthyGrowth"]:
                continue
            source = row["horizons"][horizon]
            forecasts = {name: value["horizonPrice"] for name, value in source["forecasts"].items()}
            quote = row["formationPrice"]
            cap = quote * cap_rules["adjustmentCapAsShareOfFormationPrice"]
            base = forecasts["upsideProtected"]
            growth = forecasts["growthAtReasonablePrice"]
            forecasts[CAPPED] = base + max(-cap, min(cap, cap_rules["growthWeight"] * (growth - base))) if growth is not None else base
            forecasts["fixed10"] = source["fixedQuotePaths"][str(rules["referenceRate"])]
            hurdle = forecasts["fixed10"] / (1 - rules["discount"])
            values = estimates(forecasts, rules)
            coverage[len(values["families"])] += 1
            for method, candidates in selections.items():
                if (values if method != CAPPED else forecasts)[method] >= hurdle:
                    candidates.append(row["ticker"])
        output[horizon] = {"familyCounts": dict(coverage),
                           "discountCalls": {method: sorted(names) for method, names in selections.items()}}
    return {"formation": snapshot["formation"], "horizons": output}


def compare(roots, development_path, forward_path, frozen_at):
    rules, inputs = plan()
    style = inputs["fair-value-broad-adaptive-style-registration.json"]
    pin = inputs["fair-value-broad-adaptive-style-receipt.json"]["objects"]["style-forecasts.json"]
    development = RANGES["verified"](development_path, pin)
    assert development["registrationSha256"] == rules["registrationInputs"]["fair-value-broad-adaptive-style-registration.json"]
    joined = STYLE["join_outcomes"](roots, development, style)
    cap = inputs["fair-value-capped-transfer-registration.json"]["candidates"][CAPPED]
    rank = inputs["fair-value-shortlist-ranking-registration.json"]
    return {"registrationSha256": HASH(REGISTRATION.read_bytes()), "frozenAtUtc": frozen_at,
            "sourceForwardForecastSha256": HASH(forward_path.read_bytes()),
            "forward": frozen_forward(forward_path, rules, inputs, frozen_at),
            "development": measured(joined, 5, rules, rank),
            "current": current_snapshot(inputs["company-decisions-2026-12-01.json"], cap, rules)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("roots", type=Path)
    parser.add_argument("development_path", type=Path)
    parser.add_argument("forward_path", type=Path)
    parser.add_argument("frozen_at")
    args = parser.parse_args()
    print(json.dumps(compare(**vars(args)), indent=2, sort_keys=True, allow_nan=False))
