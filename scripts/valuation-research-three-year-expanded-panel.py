"""Recompute equal-date three-year comparisons from previously scored research."""
import argparse
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path
import statistics

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research/valuation"
REGISTRATION = RESEARCH / "fair-value-three-year-expanded-panel-registration.json"


def checked(path, digest):
    data = path.read_bytes()
    if sha256(data).hexdigest() != digest:
        raise ValueError(f"Unexpected digest for {path}")
    return json.loads(data)


def series_metrics(formations, methods, excluded=frozenset()):
    results = {}
    for name in methods:
        losses, squares, without_largest, bounds = [], [], [], []
        for formation in formations:
            rows = [r for r in formation["rows"] if r["id"] not in excluded]
            known = [r for r in rows if r["actual"] is not None]
            missing = [r for r in rows if r["actual"] is None]
            total = sum(r["weight"] for r in rows)
            known_weight = sum(r["weight"] for r in known)
            if len(known) < 2 or total <= 0:
                raise ValueError(f"Insufficient outcomes in {formation['formation']}")
            error = lambda r: r["forecasts"][name] - r["actual"]
            loss = lambda r: abs(error(r))
            largest = max(known, key=lambda r: r["weight"])
            absolute = sum(r["weight"] * loss(r) for r in known)
            losses.append(100 * absolute / known_weight)
            squares.append(sum(r["weight"] * error(r) ** 2 for r in known) / known_weight)
            without_largest.append(100 * (absolute - largest["weight"] * loss(largest)) / (known_weight - largest["weight"]))
            delta = sum(r["weight"] * (loss(r) - abs(r["forecasts"]["fixed10"] - r["actual"])) for r in known)
            width = sum(r["weight"] * abs(r["forecasts"][name] - r["forecasts"]["fixed10"]) for r in missing)
            bounds.append((100 * (delta - width) / total, 100 * (delta + width) / total))
        results[name] = {"maePp": statistics.mean(losses),
                         "rmsePp": 100 * statistics.mean(squares) ** .5,
                         "withoutLargestMatchedPerDateMaePp": statistics.mean(without_largest),
                         "maeDifferenceVsFixed10BoundsPp": [statistics.mean(b[0] for b in bounds), statistics.mean(b[1] for b in bounds)]}
    return results


def build(modern_path, forecast_path, outcome_path):
    reg = json.loads(REGISTRATION.read_bytes())
    pinned = {name: checked(RESEARCH / name, digest) for name, digest in reg["inputs"].items()}
    old = pinned["fair-value-three-year-cycle-sweep-scorecard.json"]
    receipt = pinned["fair-value-company-sweep-receipt.json"]
    digest = receipt["objects"]["panels.json"]
    pack = checked(modern_path, digest)
    frozen = pinned["fair-value-september-2022-lagged-freeze.json"]
    forecast = checked(forecast_path, frozen["objects"]["forecast.json"])
    supplementary = pinned["fair-value-september-2022-prior-anchor-scorecard.json"]
    outcome = checked(outcome_path, supplementary["sourceScoreSha256"])
    if forecast["formation"] != outcome["formation"] or frozen["objects"]["forecast.json"] != outcome["forecastSha256"]:
        raise ValueError("Forecast and score refer to different formations")
    cases = {r["securityId"]: r for r in outcome["cases"]}
    eligible = [r for r in forecast["rows"] if r["eligible"]]
    if len({r["issuerId"] for r in eligible}) != len(eligible):
        raise ValueError("Repeated issuer in added formation")
    added = {"formation": forecast["formation"], "terminal": forecast["terminal"], "rows": []}
    for r in eligible:
        if r["securityId"] not in cases:
            raise ValueError(f"Missing outcome status for {r['securityId']}")
        c = cases[r["securityId"]]
        added["rows"].append({"id": r["issuerId"], "weight": r["weight"],
                              "actual": None if c["observedPrice"] is None else c["observedPrice"] / r["price"],
                              "forecasts": {m: r["forecasts"]["3"][m] / r["price"] for m in reg["methods"]}})
    groups = {}
    for floor, label in ((reg["primaryCap"], "modernThreeYear"), (reg["sensitivityCap"], "modernThreeYearAbove50B")):
        previous = pack["panels"][label]["formations"]
        new = added | {"rows": [r for r in added["rows"] if r["weight"] >= floor]}
        if new["formation"] in {f["formation"] for f in previous}:
            raise ValueError("Added formation already exists")
        panel = sorted(previous + [new], key=lambda f: f["formation"])
        for f in panel:
            if len({r["id"] for r in f["rows"]}) != len(f["rows"]):
                raise ValueError(f"Duplicate issuer in {f['formation']}")
        company_dates = Counter(r["id"] for f in panel for r in f["rows"])
        companies = set(company_dates)
        new_companies = {r["id"] for r in new["rows"]}
        prior_companies = {r["id"] for f in previous for r in f["rows"]}
        dates = []
        for f in panel:
            rows = f["rows"]
            known = [r for r in rows if r["actual"] is not None]
            dates.append({"formation": f["formation"], "terminal": f["terminal"], "eligible": len(rows),
                          "matched": len(known),
                          "matchedEligibleCapitalShare": sum(r["weight"] for r in known) / sum(r["weight"] for r in rows),
                          "metrics": series_metrics([f], reg["methods"])})
        metrics = series_metrics(panel, reg["methods"])
        added_result = series_metrics([new], reg["methods"])
        published_added = supplementary["capitalizationGroups"][str(floor)]
        if sum(r["actual"] is not None for r in new["rows"]) != published_added["matched"]:
            raise ValueError("Added formation outcome count differs from the published score")
        for method in reg["methods"]:
            if abs(added_result[method]["maePp"] - published_added["metrics"][method]["maePp"]) > 1e-8:
                raise ValueError(f"Added formation mismatch for {method}")
        # Confirm the retained seven-date data reproduce the original independently published result.
        baseline = series_metrics(previous, reg["methods"])
        for source_name, method in (("lead", "upsideProtected"), ("capped", "equalBlendCappedAt40Pct"), ("fixed8", "fixed8"), ("fixed10", "fixed10")):
            expected = old["controls"][source_name][label]
            if abs(expected["maePp"] - baseline[method]["maePp"]) > 1e-8 or abs(expected["rmsePp"] - baseline[method]["rmsePp"]) > 1e-8:
                raise ValueError(f"Prior panel mismatch for {method}")
        groups[str(floor)] = {"dates": dates, "matched": sum(d["matched"] for d in dates),
                              "eligibleObservations": sum(d["eligible"] for d in dates),
                              "uniqueIssuers": len(companies), "issuersInMultipleDates": sum(n > 1 for n in company_dates.values()),
                              "addedIssuersAlsoSeenEarlier": len(new_companies & prior_companies),
                              "metrics": metrics,
                              "leaveOneFormationOut": {f["formation"]: series_metrics(
                                  [other for other in panel if other["formation"] != f["formation"]],
                                  reg["methods"]) for f in panel},
                              "withoutApple": series_metrics(panel, reg["methods"], {"0000320193"}),
                              "withoutNvidia": series_metrics(panel, reg["methods"], {"0001045810"}),
                              "withoutAppleAndNvidia": series_metrics(panel, reg["methods"], {"0000320193", "0001045810"})}
    old_result = {}
    old2007 = pinned["fair-value-september-2007-fund-marks-scorecard.json"]
    for floor, label, legacy in ((reg["primaryCap"], "olderCycles", "primary"), (reg["sensitivityCap"], "olderCyclesAbove50B", "sensitivity")):
        source = old2007["comparisons"][legacy]
        old_metrics = {}
        for name, method in (("lead", "upsideProtected"), ("capped", "equalBlendCappedAt40Pct"), ("fixed8", "fixed8"), ("fixed10", "fixed10")):
            two = old["controls"][name][label]
            third = source["metrics"][method]
            old_metrics[method] = {"maePp": (2 * two["maePp"] + third["maePp"]) / 3,
                                   "rmsePp": ((2 * two["rmsePp"] ** 2 + third["rmsePp"] ** 2) / 3) ** .5}
        old_result[str(floor)] = {"dates": 3, "matched": old["controls"]["lead"][label]["matched"] + source["matched"],
                                  "metrics": old_metrics}
    return {"registrationSha256": sha256(REGISTRATION.read_bytes()).hexdigest(), "role": reg["role"],
            "modernPackSha256": digest, "addedForecastSha256": frozen["objects"]["forecast.json"],
            "addedScoreSha256": supplementary["sourceScoreSha256"], "modern": groups, "older": old_result}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("modern_pack", type=Path)
    parser.add_argument("forecast", type=Path)
    parser.add_argument("outcome", type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.modern_pack, args.forecast, args.outcome), indent=2, sort_keys=True, allow_nan=False))
