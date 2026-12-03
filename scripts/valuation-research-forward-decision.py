"""Read out the frozen price and company-selection comparisons."""

import argparse
from collections import defaultdict
from datetime import datetime
import json
import math
from pathlib import Path
import runpy


HERE = Path(__file__).resolve().parent
ENGINE = runpy.run_path(str(HERE / "valuation-research-operating-model-comparison.py"))
RANKING = runpy.run_path(str(HERE / "valuation-research-shortlist-ranking.py"))
RESEARCH, READ, HASH, RANGES = (ENGINE[key] for key in ("RESEARCH", "READ", "HASH", "RANGES"))
REGISTER = RESEARCH / "fair-value-forward-decision-registration.json"
RECEIPT = RESEARCH / "fair-value-forward-decision-receipt.json"


def plan():
    rules = READ(REGISTER)
    inputs = {name: RANGES["verified"](RESEARCH / name, pin) for name, pin in rules["inputs"].items()}
    return rules, inputs


def universe(rows, minimum):
    return sorted((row for row in rows if row["weight"] >= minimum), key=lambda row: row["securityId"])


def cutoff(rules, horizon):
    return (1 + rules["benchmarkRate"]) ** horizon / (1 - rules["discount"])


def selections(rows, methods, hurdle):
    return {name: {row["securityId"] for row in rows if row["forecasts"][name] >= row["price"] * hurdle}
            for name in methods}


def formation_evidence(rows, horizon, rules):
    methods = list(dict.fromkeys([rules["candidate"], *rules["priceControls"], *rules["shortlistControls"]]))
    checks = {}
    for minimum in (rules["primaryCapitalizationUsd"], rules["sensitivityCapitalizationUsd"]):
        group = universe(rows, minimum)
        calls = selections(group, methods, cutoff(rules, horizon))
        signatures = defaultdict(list)
        for name, selected in calls.items():
            signatures[tuple(sorted(selected))].append(name)
        canonical = [{"securityId": row["securityId"], "issuerId": row["issuerId"], "price": row["price"],
                      "weight": row["weight"], "forecasts": {name: row["forecasts"][name] for name in methods}}
                     for row in group]
        total = math.fsum(row["weight"] for row in group)
        candidate = rules["candidate"]
        checks[str(minimum)] = {
            "eligibleIssuers": len(group), "formationCapital": total,
            "forecastSha256": HASH(json.dumps(canonical, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()),
            "discountCallCounts": {name: len(selected) for name, selected in calls.items()},
            "identicalThresholdCalls": list(signatures.values()),
            "candidateMaeDifferenceCeiling": {name: math.fsum(row["weight"] * 100 *
                abs(row["forecasts"][candidate] - row["forecasts"][name]) / row["price"] for row in group) / total
                if total else None for name in rules["priceControls"]},
        }
    return checks


def clock(registration, expected, frozen_at):
    assert (registration["terminal"], registration["terminalCloseUtc"], registration["horizon"]) == (
        expected["terminal"], expected["terminalCloseUtc"], expected["horizon"])
    assert datetime.fromisoformat(frozen_at) < datetime.fromisoformat(expected["terminalCloseUtc"])


def archived_readiness(path, frozen_at):
    rules, inputs = plan()
    style = inputs["fair-value-forward-style-registration.json"]
    source = inputs["fair-value-forward-style-receipt.json"]
    assert datetime.fromisoformat(source["frozenAtUtc"]) <= datetime.fromisoformat(frozen_at)
    book = RANGES["verified"](path, source["objects"]["forward-styles.json"])
    assert book["registrationSha256"] == source["registrationSha256"]
    evidence = {}
    for day, cohort in book["evaluations"].items():
        clock(cohort, style["registeredEvaluations"][day], frozen_at)
        horizon = cohort["horizon"]
        rows = [row | {"securityId": sid, "forecasts": row["forecasts"][str(horizon)]} for sid, row in cohort["rows"].items()]
        evidence[day] = {"horizon": horizon, "terminalCloseUtc": cohort["terminalCloseUtc"],
                         "capitalizationCuts": formation_evidence(rows, horizon, rules)}
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "registeredAtUtc": frozen_at,
            "sourceForwardForecastSha256": HASH(path.read_bytes()), "formations": evidence}


def preflight(rows, registration, source):
    rules, inputs = plan()
    receipt = READ(RECEIPT)
    assert receipt["registrationSha256"] == HASH(REGISTER.read_bytes())
    assert receipt["sourceForwardForecastSha256"] == source["objects"]["forward-styles.json"]
    start, horizon = registration["formation"], registration["scoreHorizon"]
    spec = inputs["fair-value-forward-style-registration.json"]["registeredEvaluations"][start]
    clock(registration | {"horizon": horizon}, spec, receipt["registeredAtUtc"])
    actual = {"horizon": horizon, "terminalCloseUtc": registration["terminalCloseUtc"],
              "capitalizationCuts": formation_evidence(rows, horizon, rules)}
    assert actual == receipt["formations"][start]
    return actual


def net_hit_bounds(rows, calls, candidate, prior, discount):
    known = minimum = maximum = 0
    for row in rows:
        sid = row["securityId"]
        difference = int(sid in calls[candidate]) - int(sid in calls[prior])
        if row["observed"] is None:
            minimum += min(0, difference)
            maximum += max(0, difference)
        elif row["observed"] > row["price"] * row["indexRatio"] / (1 - discount):
            known += difference
    return {"extraKnownWinners": known, "extraWinnerBounds": [known + minimum, known + maximum]}


def price_result(low, high):
    if low is None or high is None:
        return "no-eligible-prices"
    if math.isclose(low, 0.0, abs_tol=1e-12) and math.isclose(high, 0.0, abs_tol=1e-12):
        return "tied"
    if high < -1e-12:
        return "candidate-lower-error"
    if low > 1e-12:
        return "control-lower-error"
    return "unresolved-prices-can-change-order"


def evaluate(rows, registration, source):
    evidence = preflight(rows, registration, source)
    rules, inputs = plan()
    horizon, day = evidence["horizon"], registration["formation"]
    candidate, prior = rules["candidate"], rules["priorModel"]
    rank_rules = inputs["fair-value-shortlist-ranking-registration.json"]
    output = {}
    for cap in evidence["capitalizationCuts"]:
        group = universe(rows, int(cap))
        observed = [row for row in group if row["observed"] is not None]
        unknown = [row for row in group if row["observed"] is None]
        methods = [candidate, *rules["priceControls"]]
        date_window = {"paired": observed, "unresolved": unknown}
        errors = ENGINE["losses"](observed, methods) if observed else {}
        comparisons = {}
        for control in rules["priceControls"]:
            low, high = ENGINE["date_loss_bounds"](date_window, candidate, control)["maePp"] if group else (None, None)
            comparisons[control] = {"observedDifference": errors[candidate]["maePp"] - errors[control]["maePp"] if observed else None,
                                    "allOutcomeBounds": [low, high], "result": price_result(low, high)}
        calls = selections(group, (candidate, prior), cutoff(rules, horizon))
        rate, discount = rules["benchmarkRate"], rules["discount"]
        output[cap] = {
            "matchedPrices": len(observed), "unresolvedPrices": len(unknown),
            "matchedCapitalShare": math.fsum(row["weight"] for row in observed)
            / evidence["capitalizationCuts"][cap]["formationCapital"] if group else None,
            "priceErrorVersusControls": comparisons,
            "thresholdCallDifferenceVersusPrior": net_hit_bounds(group, calls, candidate, prior, discount),
            "capitalWeightedCalls": ENGINE["capital_weighted_calls"]([group], (candidate, prior), horizon, rate, discount)
            if group else None,
            "equalSizeShortlist": RANKING["compare"](
                {day: group}, [candidate, *rules["shortlistControls"]], horizon, rate, discount, rank_rules),
        }
    return evidence | {"outcomeReadout": output}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("forward_style_forecasts", type=Path)
    parser.add_argument("registered_at")
    args = parser.parse_args()
    print(json.dumps(archived_readiness(args.forward_style_forecasts, args.registered_at),
                     sort_keys=True, indent=2, allow_nan=False))
