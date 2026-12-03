"""Compare matched price targets on the companies flagged by the working forecast."""
import argparse
from datetime import datetime
import json
from pathlib import Path
import runpy
from statistics import fmean

HERE = Path(__file__).resolve().parent
ENGINE = runpy.run_path(str(HERE / "valuation-research-operating-model-comparison.py"))
READ, HASH, RESEARCH = (ENGINE[key] for key in ("READ", "HASH", "RESEARCH"))
VERIFIED = ENGINE["RANGES"]["verified"]
REGISTER = RESEARCH / "fair-value-called-target-accuracy-registration.json"
FORWARD = RESEARCH / "fair-value-forward-called-target-accuracy-registration.json"


def cover(rows, method, hurdle):
    paired = [row for row in rows if row["observed"] is not None]
    assert hurdle is not None or not paired
    total_weight = sum(row["weight"] for row in rows)
    paired_weight = sum(row["weight"] for row in paired)
    return {
        "eligible": len(rows),
        "matched": len(paired),
        "verifiedTargetReached": sum(row["observed"] >= row["forecasts"][method] for row in paired),
        "verifiedMajorWinners": sum(row["observed"] > hurdle for row in paired),
        "verifiedReachedTargetAndWon": sum(row["observed"] >= row["forecasts"][method] and row["observed"] > hurdle
                                           for row in paired),
        "matchedCapitalShare": paired_weight / total_weight if total_weight else None,
    }


def compare(groups, methods, working):
    comparisons, missing = [], []
    for rows in groups:
        paired = [row for row in rows if row["observed"] is not None]
        if paired:
            comparisons.append(ENGINE["losses"](paired, methods))
        if rows:
            missing.append({"paired": paired, "unresolved": [row for row in rows if row["observed"] is None]})
    bounds = {}
    if missing:
        for control in methods:
            if control != working:
                spans = [ENGINE["date_loss_bounds"](window, working, control)["maePp"] for window in missing]
                bounds[control] = [fmean(span[side] for span in spans) for side in (0, 1)]
    return {"formationsWithMatchedOutcomes": len(comparisons), "formationsWithEligibleCompanies": len(missing),
            "errors": ENGINE["pool"](comparisons, methods) if comparisons else {},
            "workingMaeDifferenceBounds": bounds}


def score_panel(panel, methods, working, rate, discount):
    cutoff = (1 + rate) ** panel["horizon"] / (1 - discount)
    calls, other, omit_largest = [], [], []
    coverage = {}
    for window in panel["formations"]:
        rows = [row | {"price": 1, "observed": row["actual"]} for row in window["rows"]]
        selected = [row for row in rows if row["forecasts"][working] >= cutoff]
        remaining = [row for row in rows if row["forecasts"][working] < cutoff]
        largest = min(selected, key=lambda row: (-row["weight"], row["id"]), default=None)
        calls.append(selected)
        other.append(remaining)
        omit_largest.append([row for row in selected if row is not largest])
        index_ratio = window["indexRatio"]
        hurdle = index_ratio / (1 - discount) if index_ratio is not None else None
        coverage[window["formation"]] = {"calls": cover(selected, working, hurdle),
            "otherEligible": cover(remaining, working, hurdle)}
    def totals(group):
        return {name: sum(date[group][name] for date in coverage.values()) for name in
                ("eligible", "matched", "verifiedTargetReached", "verifiedMajorWinners", "verifiedReachedTargetAndWon")}

    return {"horizon": panel["horizon"], "workingForecast": working, "coverage": coverage,
            "calls": totals("calls") | compare(calls, methods, working),
            "otherEligible": totals("otherEligible") | compare(other, methods, working),
            "callsOnDatesWithTwoOrMoreSelections": compare([group for group in calls if len(group) > 1], methods, working),
            "callsWithoutLargestEachDate": compare(omit_largest, methods, working)}


def score(pack_path):
    rules = READ(REGISTER)
    inputs = {name: VERIFIED(RESEARCH / name, digest) for name, digest in rules["inputs"].items()}
    convention = inputs["fair-value-undervaluation-registration.json"]
    digest = inputs["fair-value-company-sweep-receipt.json"]["objects"]["panels.json"]
    pack = VERIFIED(pack_path, digest)
    results = {}
    for name in rules["panels"]:
        panel = pack["panels"][name]
        model = rules["workingMethodsByHorizon"][str(panel["horizon"])]
        results[name] = score_panel(panel, rules["methods"], model, convention["benchmarkRates"][0],
                                    convention["minimumDiscount"])
    primary = results[rules["primaryPanel"]]
    called, trimmed = primary["calls"], primary["callsWithoutLargestEachDate"]
    method = primary["workingForecast"]
    robust = bool(called["errors"] and trimmed["errors"] and all(
        called["errors"][method]["maePp"] < called["errors"][control]["maePp"]
        and called["workingMaeDifferenceBounds"][control][1] < 0
        and trimmed["errors"][method]["maePp"] < trimmed["errors"][control]["maePp"]
        for control in ("fixed8", "fixed10")
    ))
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "matchedPackSha256": digest,
            "robustPrimaryCalledPriceEdge": robust, "panels": results}


def forward(handoff_path, horizon, rehearsal=False):
    handoff = READ(handoff_path)
    rules = READ(FORWARD)
    development = VERIFIED(REGISTER, rules["developmentRulesSha256"])
    roster_digest = rules["rosterRegistrationSha256"]
    roster = VERIFIED(RESEARCH / "fair-value-recover-balance-forward-registration.json", roster_digest)
    cohort = roster["cohorts"][handoff["formation"]]
    assert handoff["healthForecastSha256"] == roster["forecastSha256"]
    assert handoff["rosterRegistrationSha256"] == roster_digest
    assert datetime.fromisoformat(rules["registeredAtUtc"]) < datetime.fromisoformat(cohort["closeAt"])
    if rehearsal:
        assert handoff["formation"] < handoff["terminal"] < cohort["terminal"]
    else:
        assert (horizon, handoff["terminal"]) == (cohort["horizon"], cohort["terminal"])
    rows = handoff["rows"]
    assert len(rows) == len({row["id"] for row in rows}) == cohort["recoveredHealthCompanies"]
    assert all(row["weight"] >= roster["cutoffUsd"] for row in rows)
    convention_name = "fair-value-undervaluation-registration.json"
    convention = VERIFIED(RESEARCH / convention_name, development["inputs"][convention_name])
    working = development["workingMethodsByHorizon"][str(horizon)]
    scorecard = score_panel({"horizon": horizon, "formations": [handoff]}, development["methods"], working,
                            convention["benchmarkRates"][0], convention["minimumDiscount"])
    result = {"registrationSha256": HASH(FORWARD.read_bytes()), "rosterRegistrationSha256": roster_digest,
              "workingForecast": working, "eligible": len(rows), "selected": scorecard["calls"]["eligible"]}
    if handoff["indexRatio"] is not None:
        result["score"] = scorecard
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pack", type=Path)
    parser.add_argument("--forward-horizon", type=int, choices=(3, 5, 7))
    parser.add_argument("--rehearsal", action="store_true")
    args = parser.parse_args()
    if args.rehearsal and args.forward_horizon is None:
        parser.error("--rehearsal requires --forward-horizon")
    result = forward(args.pack, args.forward_horizon, args.rehearsal) if args.forward_horizon else score(args.pack)
    print(json.dumps(result, indent=2, sort_keys=True, allow_nan=False))
