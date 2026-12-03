"""Test ranking by two stress checks within the existing five-year shortlist."""

import argparse
import json
from pathlib import Path
import runpy
from subprocess import check_output

HERE = Path(__file__).resolve().parent
OPERATING = runpy.run_path(str(HERE / "valuation-research-operating-shortlist.py"))
STRESS = runpy.run_path(str(HERE / "valuation-research-shortlist-stress.py"))
READ, HASH, RESEARCH, pinned, BASE = (OPERATING[key] for key in ("READ", "HASH", "RESEARCH", "pinned", "BASE"))
CAPPED, COMBINED = OPERATING["CAPPED"], STRESS["COMBINED"]
JOINT, SIZE = "jointStress", "capitalization"
REGISTER = RESEARCH / "fair-value-shortlist-stress-triage-registration.json"
HORIZON = 5


def called_group(rows, rate, discount, multiplier):
    hurdle = (1 + rate) ** HORIZON / (1 - discount)
    selected = []
    for row in rows:
        forecast = row["forecasts"][CAPPED]
        if forecast < row["price"] * hurdle:
            continue
        operating = row["forecasts"][OPERATING["REPORTED"]] if row["underwriting"] is not None else None
        stress = forecast * multiplier
        score = min(stress, operating) if operating is not None else 0.0
        selected.append(row | {"forecasts": {CAPPED: forecast, COMBINED: stress, JOINT: score,
                                             SIZE: row["weight"] * row["price"]}})
    return selected


def rank(rows, method):
    return sorted(rows, key=lambda row: (-round(row["forecasts"][method] / row["price"], 12), -row["weight"], row["issuerId"]))


def winners(rows, discount):
    return {row["issuerId"] for row in rows if row["observed"] is not None and
            row["observed"] > row["price"] * row["indexRatio"] / (1 - discount)}


def paired_hits(candidate, control, known, unresolved):
    only_candidate, only_control = candidate - control, control - candidate
    advantage = len(only_candidate & known) - len(only_control & known)
    return [advantage - len(only_control & unresolved), advantage + len(only_candidate & unresolved)]


def prioritize(groups, rate, discount):
    methods = (CAPPED, JOINT, SIZE)
    totals = {method: {"verifiedHits": 0, "unresolvedPicks": 0, "correctlyOrderedWinnerPairs": 0} for method in methods}
    bounds = {method: [0, 0] for method in (CAPPED, SIZE)}
    dates, pairs, budget = {}, 0, 0
    for day, rows in groups.items():
        ids = {row["issuerId"] for row in rows}
        assert len(ids) == len(rows)
        limit = (len(rows) + 1) // 2
        chosen = {method: {row["issuerId"] for row in rank(rows, method)[:limit]} for method in methods}
        known = winners(rows, discount)
        unresolved = {row["issuerId"] for row in rows if row["observed"] is None}
        ordering = STRESS["ENGINE"]["qualification"]([row for row in rows if row["observed"] is not None],
                                                        methods, HORIZON, rate, discount)["byModel"]
        dates[day] = {"supportedCalls": len(rows), "picksPerMethod": limit,
                      "hits": {method: len(picks & known) for method, picks in chosen.items()}}
        budget += limit
        pairs += ordering[CAPPED]["winnerPairs"]
        for method, picks in chosen.items():
            totals[method]["verifiedHits"] += len(picks & known)
            totals[method]["unresolvedPicks"] += len(picks & unresolved)
            totals[method]["correctlyOrderedWinnerPairs"] += ordering[method]["correctOrder"]
        for method in bounds:
            interval = paired_hits(chosen[JOINT], chosen[method], known, unresolved)
            bounds[method] = [cumulative + change for cumulative, change in zip(bounds[method], interval, strict=True)]
    return {"picksPerMethod": budget, "methods": totals, "jointStressHitDifferenceBounds": bounds,
            "matchedWinnerPairs": pairs, "dates": dates}


def dated_shortlist(snapshot):
    script = HERE / "valuation-research-company.ts"
    reports = json.loads(check_output(["node", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
                                       str(script), "--snapshot", str(snapshot), "--shortlist", "--json"]))
    rows = reports["companies"]
    supported = [row for row in rows if row["clearsBothFiveYearChecks"] is not None]
    return {"snapshotSha256": reports["snapshotSha256"], "baseCalls": len(rows), "supportedOperatingChecks": len(supported),
            "passesBothChecks": [row["ticker"] for row in supported if row["clearsBothFiveYearChecks"]]}


def score(forecasts, development):
    rules = READ(REGISTER)
    inputs = {name: pinned(RESEARCH / name, digest) for name, digest in rules["inputs"].items()}
    receipt = inputs["fair-value-operating-shortlist-receipt.json"]
    panel = pinned(forecasts, receipt["objects"]["forecasts.json"])
    assert panel["registrationSha256"] == receipt["registrationSha256"]
    sample = inputs["fair-value-operating-acceleration-registration.json"]
    source = inputs["fair-value-undervaluation-registration.json"]
    rate, discount = source["benchmarkRates"][0], source["minimumDiscount"]
    market = inputs["fair-value-market-cape-transfer-freeze.json"]["marketByDate"]
    stress = inputs["fair-value-shortlist-stress-registration.json"]["combinedValuationStress"]
    haircut = ((1 - stress["annualValueHaircut"]) / (1 + stress["additionalAnnualDilution"])) ** HORIZON
    five_year = panel | {"cohorts": {key: cohort for key, cohort in panel["cohorts"].items()
                                      if sample["cohorts"][key].get("development", {}).get("horizon") == HORIZON}}
    dates = BASE["TRIAL"]["development_windows"](five_year, sample, development)[HORIZON]
    results = {}
    for cap in rules["capitalizationCutsUsd"]:
        base = {day: called_group([r for r in rows if r["weight"] >= cap], rate, discount,
                                  market[day]["multipliers"][str(HORIZON)] * haircut) for day, rows in dates.items()}
        supported = {day: [row for row in rows if row["underwriting"] is not None] for day, rows in base.items()}
        counts = {method: STRESS["fixed_counts"](base, method, HORIZON, rate, discount) for method in (CAPPED, COMBINED, JOINT)}
        results[cap] = {"fixedThreshold": counts, "supportedPriorityComparisons": prioritize(supported, rate, discount)}
    primary = results[rules["capitalizationCutsUsd"][0]]["supportedPriorityComparisons"]
    snapshot = RESEARCH / "company-decisions-2026-12-01-coverage-extension.json"
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "development": results,
            "advances": all(interval[0] > 0 for interval in primary["jointStressHitDifferenceBounds"].values()),
            "current": dated_shortlist(snapshot)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("forecasts", type=Path)
    parser.add_argument("development", type=Path)
    args = parser.parse_args()
    print(json.dumps(score(args.forecasts, args.development), indent=2, sort_keys=True, allow_nan=False))
