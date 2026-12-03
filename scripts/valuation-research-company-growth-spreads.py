"""Evaluate predicted differences in original-share price growth within the same period."""
from argparse import ArgumentParser
from hashlib import sha256
from itertools import combinations
import json
from pathlib import Path
from statistics import mean

ROOT = Path(__file__).resolve().parents[1]
METHODS = ("upsideProtected", "equalBlendCappedAt40Pct", "equalGrowth")


def checked(path, expected):
    raw = path.read_bytes()
    if sha256(raw).hexdigest() != expected:
        raise ValueError(f"Unexpected digest for {path}")
    return json.loads(raw)


def date_metrics(rows, equal_weights=False):
    totals = {method: [0.0, 0.0] for method in METHODS}
    weights = 0.0
    pair_count = 0
    for a, b in combinations((r for r in rows if r["actual"] is not None), 2):
        gap = a["actual"] - b["actual"]
        w = 1 if equal_weights else a["weight"] * b["weight"]
        weights += w
        pair_count += 1
        for method in METHODS:
            prediction = 0 if method == "equalGrowth" else a["forecasts"][method] - b["forecasts"][method]
            agreement = 0.5 if gap == 0 or abs(prediction) < 1e-12 else float(prediction * gap > 0)
            totals[method][0] += w * agreement
            totals[method][1] += w * abs(prediction - gap)
    if not pair_count:
        return None
    return {"pairs": pair_count, "metrics": {method: {"directionAccuracyPct": 100 * hits / weights,
            "growthGapMaePp": 100 * error / weights} for method, (hits, error) in totals.items()}}


def compare(formations, equal_weights=False):
    dates = [date_metrics(rows, equal_weights) for rows in formations]
    active = [d for d in dates if d]
    return {"scoreableDates": len(active), "totalDates": len(dates), "pairAppearances": sum(d["pairs"] for d in active),
            "equalDateMetrics": {m: {k: mean(d["metrics"][m][k] for d in active)
            for k in ("directionAccuracyPct", "growthGapMaePp")} for m in METHODS}}


def run(panel_path, forecast_path, outcome_path):
    research = ROOT / "research/valuation"
    reg = json.loads((research / "fair-value-three-year-expanded-panel-registration.json").read_bytes())
    inputs = {name: checked(research / name, pin) for name, pin in reg["inputs"].items()}
    panel = checked(panel_path, inputs["fair-value-company-sweep-receipt.json"]["objects"]["panels.json"])["panels"]
    book = checked(forecast_path, inputs["fair-value-september-2022-lagged-freeze.json"]["objects"]["forecast.json"])
    outcome = checked(outcome_path, inputs["fair-value-september-2022-prior-anchor-scorecard.json"]["sourceScoreSha256"])
    actuals = {r["securityId"]: r["observedPrice"] for r in outcome["cases"]}
    rows = []
    for r in book["rows"]:
        if not r["eligible"] or r["weight"] < 1e11:
            continue
        actual = actuals[r["securityId"]]
        rows.append({"id": r["issuerId"], "weight": r["weight"], "forecasts": {m: r["forecasts"]["3"][m] / r["price"] for m in METHODS[:-1]},
                     "actual": actual / r["price"] if actual is not None else None})
    groups = {k: [f["rows"] for f in panel[k]["formations"]] for k in ("modernThreeYear", "modernFiveYear", "legacySevenYear")}
    groups["modernThreeYear"].append(rows)
    return {"scope": "Descriptive analysis of previously scored $100B development cohorts. Each pair compares original-share price growth over the same date and horizon. Weight by the product of formation caps within each date and give dates equal weight. A common growth forecast for every stock predicts a gap of zero. Ties earn half credit. Pairs share issuers and market periods.",
            "groups": {name: {
                "capWeighted": compare(formations),
                "equalPairWeight": compare(formations, equal_weights=True),
                "withoutNvidia": compare([[r for r in rows if r["id"] != "0001045810"] for rows in formations]),
            } for name, formations in groups.items()}}


if __name__ == "__main__":
    parser = ArgumentParser(description=__doc__)
    for name in ("panel", "forecast", "outcome"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    print(json.dumps(run(args.panel, args.forecast, args.outcome), indent=2, allow_nan=False))
