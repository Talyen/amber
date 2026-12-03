"""Test seven-year company forecasts after resetting their formation-wide average."""

import argparse
from hashlib import sha256
import json
import math
from pathlib import Path
import runpy
from statistics import fmean

HERE = Path(__file__).resolve().parent
RESEARCH = HERE.parent / "research" / "valuation"
REGISTER = RESEARCH / "fair-value-seven-year-level-anchor-registration.json"
RECEIPT = RESEARCH / "fair-value-seven-year-level-anchor-receipt.json"
STYLE = runpy.run_path(str(HERE / "valuation-research-broad-adaptive-style.py"))
RANKING = runpy.run_path(str(HERE / "valuation-research-shortlist-ranking.py"))
CHART = runpy.run_path(str(HERE / "valuation-research-calibrated-september-score.py"))
EARLY = "fair-value-september-1998-seven-year"
CRISIS = "fair-value-crisis-seven-year-receipt.json"
LEGACY = "fair-value-seven-year-diluted-shares-receipt.json"
BENCHMARK = "fair-value-undervaluation-registration.json"
RANKING_RULES = "fair-value-shortlist-ranking-registration.json"
CAPPED, PRIMARY, SENSITIVITY = "equalBlendCappedAt40Pct", "formationMeanAnchoredAt8Pct", "formationMeanAnchoredAt10Pct"
CONTROLS = (CAPPED, "upsideProtected", "growthAtReasonablePrice", "fixed8", "fixed10")
METHODS = (*CONTROLS, PRIMARY, SENSITIVITY)
HORIZON = 7


def checked_bytes(path, digest):
    raw = path.read_bytes()
    assert sha256(raw).hexdigest() == digest, path
    return raw


def plan():
    raw = REGISTER.read_bytes()
    rules = json.loads(raw)
    return sha256(raw).hexdigest(), {name: json.loads(checked_bytes(RESEARCH / name, digest))
                                    for name, digest in rules["inputs"].items()}


def prepare_formation(rows, cutoff, rates):
    growers = [row for row in rows if row["positiveRevenueGrowth"] and row["capitalizationProxy"] >= cutoff]
    assert growers and len({row["issuerId"] for row in growers}) == len(growers)
    capital = sum(row["capitalizationProxy"] for row in growers)
    mean = sum(row["capitalizationProxy"] * row["forecasts"]["7"][CAPPED] / row["price"] for row in growers) / capital
    targets = {PRIMARY: (1 + rates[1]) ** HORIZON, SENSITIVITY: (1 + rates[0]) ** HORIZON}
    selected = []
    for row in growers:
        price = row["price"]
        base = {name: row["forecasts"]["7"][name] for name in CONTROLS}
        assert price > 0 and all(value > 0 for value in base.values())
        forecasts = base | {name: base[CAPPED] / mean * ratio for name, ratio in targets.items()}
        selected.append({"issuerId": row["issuerId"], "name": row["ticker"], "price": price,
                         "weight": row["capitalizationProxy"], "forecasts": forecasts})
    for name, expected in targets.items():
        actual = sum(row["weight"] * row["forecasts"][name] / row["price"] for row in selected) / capital
        assert math.isclose(actual, expected, rel_tol=1e-12)
    return {"cappedBlendMeanPriceRatio": mean, "anchorPriceRatios": targets, "rows": selected}


def freeze(early_path, crisis_path, legacy_path):
    digest, inputs = plan()
    early = json.loads(checked_bytes(early_path, inputs[f"{EARLY}-freeze.json"]["objects"]["forecast.json"]))
    crisis = json.loads(checked_bytes(crisis_path, inputs[CRISIS]["objects"]["forecast.json"]))
    legacy = json.loads(checked_bytes(legacy_path, inputs[LEGACY]["objects"]["freeze.json"]))
    books = [early["forecast"], crisis["forecast"], *legacy["forecastsByYear"].values()]
    rates = inputs[BENCHMARK]["benchmarkRates"]
    assert rates[:2] == [0.10, 0.08]
    return {"registrationSha256": digest,
            "capitalizationCuts": {str(cut): {book["formation"]: prepare_formation(book["rows"], cut, rates) for book in books}
                                   for cut in (100_000_000_000, 50_000_000_000)}}


def joined(checked, early, crisis, legacy, index):
    outcomes = {
        early["formation"]: (early["terminal"], early["indexPriceRatio"],
                             {row["ticker"]: row["observedOriginalShareClose"] for row in early["coverage"]}),
        crisis["formation"]: (crisis["terminal"], crisis["marketPriceRatio"],
                               {row["ticker"]: row["terminal"] for row in crisis["coverage"] if row["positiveRevenueGrowth"]}),
    }
    for window in legacy["windows"]:
        start, end = window["formation"], window["terminal"]
        outcomes[start] = (end, index[end] / index[start], {name: row["observed"] for name, row in window["evidence"].items()})
    assert checked.keys() == outcomes.keys()
    terminal, rows = {}, {}
    for day, formation in checked.items():
        terminal[day], ratio, marks = outcomes[day]
        rows[day] = [item | {"observed": marks[item["name"]], "indexRatio": ratio} for item in formation["rows"]]
    return terminal, rows


def absolute_bounds(rows_by_date, method, control):
    bounds = []
    for rows in rows_by_date.values():
        if rows:
            window = {"paired": [row for row in rows if row["observed"] is not None],
                      "unresolved": [row for row in rows if row["observed"] is None]}
            bounds.append(STYLE["ENGINE"]["date_loss_bounds"](window, method, control)["maePp"])
    return [fmean(bound[i] for bound in bounds) for i in (0, 1)]


def score(forecasts, early_path, crisis_path, legacy_path, index_path):
    registration, inputs = plan()
    receipt = json.loads(RECEIPT.read_bytes())
    locked = json.loads(checked_bytes(forecasts, receipt["objects"]["forecasts.json"]))
    assert locked["registrationSha256"] == registration == receipt["registrationSha256"]
    early = json.loads(checked_bytes(early_path, inputs[f"{EARLY}-receipt.json"]["objects"]["score.json"]))
    crisis = json.loads(checked_bytes(crisis_path, inputs[CRISIS]["objects"]["score.json"]))
    legacy = json.loads(checked_bytes(legacy_path, inputs[LEGACY]["objects"]["report.json"]))
    checked_bytes(index_path, inputs[LEGACY]["objects"]["^GSPC.json"])
    index, _ = CHART["chart_data"](index_path)
    rate, discount = inputs[BENCHMARK]["benchmarkRates"][0], inputs[BENCHMARK]["minimumDiscount"]
    groups = {}
    for cut, formations in locked["capitalizationCuts"].items():
        terminal, rows = joined(formations, early, crisis, legacy, index)
        groups[cut] = {
            "priceAndCalls": STYLE["report_methods"](rows, METHODS, rate, discount, HORIZON),
            "sameSize": RANKING["compare"](rows, METHODS, HORIZON, rate, discount, inputs[RANKING_RULES]),
            "matchedDistinctIssuers": len({row["issuerId"] for items in rows.values() for row in items if row["observed"] is not None}),
            "allWindowsOverlapFrom": max(rows), "allWindowsOverlapThrough": min(terminal.values()),
            "primaryAbsoluteErrorDifferenceBoundsPp": {control: absolute_bounds(rows, PRIMARY, control) for control in (CAPPED, "fixed8")},
        }
    primary = groups["100000000000"]
    errors = primary["priceAndCalls"]["error"]
    without_largest = primary["priceAndCalls"]["withoutLargestEachDate"]
    bounds = primary["primaryAbsoluteErrorDifferenceBoundsPp"]
    checks = {control: {"lowerMaeAndRmse": all(errors[PRIMARY][metric] < errors[control][metric] for metric in ("maePp", "rmsePp")),
                        "lowerMaeWithoutLargest": without_largest[PRIMARY]["maePp"] < without_largest[control]["maePp"],
                        "lowerMaeAcrossMissingPrices": bounds[control][1] < 0} for control in (CAPPED, "fixed8")}
    return {"registrationSha256": registration, "forecastSha256": receipt["objects"]["forecasts.json"],
            "scope": "Overlapping older development windows", "groups": groups, "primaryChecks": checks,
            "advanceCandidate": all(all(check.values()) for check in checks.values())}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    build = modes.add_parser("freeze")
    for name in ("early_forecasts", "crisis_forecasts", "legacy_forecasts"):
        build.add_argument(name, type=Path)
    review = modes.add_parser("score")
    for name in ("forecasts", "early_outcome", "crisis_outcome", "legacy_outcomes", "index"):
        review.add_argument(name, type=Path)
    args = parser.parse_args()
    result = (freeze(args.early_forecasts, args.crisis_forecasts, args.legacy_forecasts) if args.mode == "freeze" else
              score(args.forecasts, args.early_outcome, args.crisis_outcome, args.legacy_outcomes, args.index))
    print(json.dumps(result, indent=2, sort_keys=True, allow_nan=False))
