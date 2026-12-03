"""Compare frozen forecasts at the same shortlist size per formation."""

import argparse
import json
from pathlib import Path
import runpy

HERE = Path(__file__).resolve().parent
RESEARCH = HERE.parent / "research" / "valuation"
REGISTER = RESEARCH / "fair-value-shortlist-ranking-registration.json"


def rank_names(rows, method, size_control, count):
    if method == size_control:
        key = lambda row: (-row["weight"], row["issuerId"])
    else:
        key = lambda row: (-round(row["forecasts"][method] / row["price"], 12), -row["weight"], row["issuerId"])
    return {row["issuerId"] for row in sorted(rows, key=key)[:count]}


def compare(windows, methods, horizon, rate, discount, rules, *, include_issuer_picks=False, include_size_bounds=False):
    reference, size_control = (rules[key] for key in ("referenceMethod", "sizeControl"))
    assert reference in methods and size_control not in methods and len(set(methods)) == len(methods)
    names = [*methods, size_control]
    cutoff = (1 + rate) ** horizon / (1 - discount)
    counts, weights = {}, {}
    size_bounds = {method: [0, 0] for method in names}
    for method in names:
        counts[method] = {"hits": 0, "misses": 0, "unresolved": 0, "extraKnownHits": 0, "extraHitBounds": [0, 0]}
        weights[method] = {"hits": 0.0, "known": 0.0, "extraWinnerBounds": [0.0, 0.0]}

    observations = closed = winner_count = 0
    winner_weight = 0.0
    dates = {}
    for formation, rows in sorted(windows.items()):
        if not rows:
            continue
        ids = {row["issuerId"]: row["name"] for row in rows}
        assert len(ids) == len(rows)
        assert all(row["forecasts"][method] is not None for row in rows for method in methods)
        base = {row["issuerId"] for row in rows if row["forecasts"][reference] >= row["price"] * cutoff}
        budget = len(base)
        selections = {method: base if method == reference else rank_names(rows, method, size_control, budget)
                      for method in names}
        total = sum(row["weight"] for row in rows)
        observed = {row["issuerId"] for row in rows if row["observed"] is not None}
        if include_size_bounds:
            unresolved = ids.keys() - observed
            by_size = selections[size_control]
            for method, selected in selections.items():
                size_bounds[method][0] -= len((by_size - selected) & unresolved)
                size_bounds[method][1] += len((selected - by_size) & unresolved)
        winners = {row["issuerId"] for row in rows if row["issuerId"] in observed and
                   row["observed"] > row["price"] * row["indexRatio"] / (1 - discount)}
        winner_weight += sum(row["weight"] / total for row in rows if row["issuerId"] in winners)
        observations += len(rows)
        closed += len(observed)
        winner_count += len(winners)
        dates[formation] = {"eligible": len(rows), "picksPerMethod": budget, "majorWinners": sorted(ids[key] for key in winners),
                            "picks": {method: sorted(ids[key] for key in selected) for method, selected in selections.items()}}
        if include_issuer_picks:
            dates[formation]["pickIssuerIds"] = {method: sorted(selected) for method, selected in selections.items()}
        for row in rows:
            issuer, weight = row["issuerId"], row["weight"] / total
            for method, selected in selections.items():
                called = issuer in selected
                change = int(called) - int(issuer in base)
                count, capital = counts[method], weights[method]
                if issuer not in observed:
                    count["unresolved"] += called
                    for i, extent in enumerate((min(change, 0), max(change, 0))):
                        count["extraHitBounds"][i] += extent
                        capital["extraWinnerBounds"][i] += extent * weight
                    continue
                capital["known"] += weight if called else 0.0
                if issuer in winners:
                    count["hits"] += called
                    count["extraKnownHits"] += change
                    capital["hits"] += weight if called else 0.0
                    for i in (0, 1):
                        count["extraHitBounds"][i] += change
                        capital["extraWinnerBounds"][i] += change * weight
                else:
                    count["misses"] += called

    result = {}
    picks = sum(date["picksPerMethod"] for date in dates.values())
    for method in names:
        tallies, capital = counts[method], weights[method]
        hits, misses = tallies["hits"], tallies["misses"]
        assert hits + misses + tallies["unresolved"] == picks
        result[method] = tallies | {
            "matchedPrecision": hits / (hits + misses) if hits + misses else None,
            "matchedCapitalPrecision": capital["hits"] / capital["known"] if capital["known"] else None,
            "matchedCapitalRecall": capital["hits"] / winner_weight if winner_weight else None,
            "extraWinnerCapitalShareBounds": [value / len(dates) for value in capital["extraWinnerBounds"]] if dates else None,
        }
        if include_size_bounds:
            known_gap = hits - counts[size_control]["hits"]
            result[method]["winnerDifferenceBoundsVsSize"] = [known_gap + delta for delta in size_bounds[method]]
    return {"picksPerMethod": picks, "observations": observations, "verifiedOutcomes": closed,
            "observedWinners": winner_count, "formations": dates, "methods": result}


def replay(capped, march, january, june, june_audit, style_roots, style_forecasts):
    from hashlib import sha256

    calls = runpy.run_path(str(HERE / "valuation-research-capital-weighted-calls.py"))
    style = runpy.run_path(str(HERE / "valuation-research-broad-adaptive-style.py"))
    rules = json.loads(REGISTER.read_bytes())
    refs = style["READ"](style["ECONOMICS"]["CALLS"]["REGISTRATION"])
    h, cap = rules["historicalHorizon"], rules["minimumCapitalization"]
    rate, discount = refs["benchmarkRates"][0], refs["minimumDiscount"]
    windows = calls["rehearsal_cohorts"](capped, march, january, june, june_audit, h, rate, cap)
    full = {window["formation"]: window["paired"] + window["unresolved"] for window in windows}
    receipts = style["READ"](style["RECEIPT"])
    frozen = style["RANGES"]["verified"](style_forecasts, receipts["objects"]["style-forecasts.json"])
    assert frozen["registrationSha256"] == sha256(style["REGISTRATION"].read_bytes()).hexdigest()
    joined = style["join_outcomes"](style_roots, frozen, style["READ"](style["REGISTRATION"]))
    wide = {frozen["cohorts"][label]["formation"]: [row for row in rows if row["weight"] >= cap]
            for label, rows in joined.items()}
    cash = rules["cashMethod"]
    cash_common = {day: [row for row in rows if row["forecasts"][cash] is not None] for day, rows in wide.items()}
    return {"scope": rules["scope"], "registrationSha256": sha256(REGISTER.read_bytes()).hexdigest(), "horizon": h,
            "eightFormationComparison": compare(full, rules["coreMethods"], h, rate, discount, rules),
            "threeFormationStyleComparison": compare(wide, rules["coreMethods"] + rules["adaptiveMethods"], h, rate, discount, rules),
            "normalizedOwnerCashCommonCoverage": compare(cash_common, [*rules["coreMethods"], cash], h, rate, discount, rules)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("capped", "march", "january", "june", "june_audit", "style_roots", "style_forecasts"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    print(json.dumps(replay(**vars(args)), indent=2, sort_keys=True, allow_nan=False))
