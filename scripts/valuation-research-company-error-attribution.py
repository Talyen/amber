"""Attribute price forecast error to formation-level bias and issuer dispersion."""

import argparse
from datetime import datetime
import hashlib
import json
import math
from pathlib import Path
import runpy
from statistics import fmean

HERE = Path(__file__).resolve().parent
RESEARCH = HERE.parent / "research" / "valuation"
REGISTER = RESEARCH / "fair-value-company-error-attribution-registration.json"
BASELINE = ("equalBlendCappedAt40Pct", "upsideProtected", "growthAtReasonablePrice", "fixed8", "fixed10")


def weighted(values, weights):
    return sum(weight * value for value, weight in zip(values, weights, strict=True)) / sum(weights)


def moments(rows, methods):
    assert rows and all(row["observed"] is not None for row in rows)
    weights = [row["weight"] for row in rows]
    actual = [100 * (row["observed"] / row["price"] - 1) for row in rows]
    realized = weighted(actual, weights)
    variance = weighted([(value - realized) ** 2 for value in actual], weights)
    index_ratio = rows[0]["indexRatio"]
    assert all(row["indexRatio"] == index_ratio for row in rows)
    models = {}
    for method in methods:
        estimates = [100 * (row["forecasts"][method] / row["price"] - 1) for row in rows]
        errors = [forecast - value for forecast, value in zip(estimates, actual, strict=True)]
        bias, mse = weighted(errors, weights), weighted([error ** 2 for error in errors], weights)
        centered = weighted([(error - bias) ** 2 for error in errors], weights)
        assert math.isclose(mse, bias ** 2 + centered, rel_tol=1e-12, abs_tol=1e-12)
        if method in ("fixed8", "fixed10"):
            assert math.isclose(centered, variance, rel_tol=1e-12, abs_tol=1e-12)
        models[method] = {"biasPp": bias, "levelMsePp2": bias ** 2, "centeredMsePp2": centered, "totalMsePp2": mse}
    return {"matched": len(rows), "realizedGainPp": realized, "indexGainPp": 100 * (index_ratio - 1),
            "fixedPathCenteredMsePp2": variance, "models": models}


def pool(formations, methods):
    if not formations:
        return None
    baseline = fmean(row["fixedPathCenteredMsePp2"] for row in formations)
    models = {}
    for method in methods:
        data = [row["models"][method] for row in formations]
        pooled = {key: fmean(row[key] for row in data) for key in data[0]}
        level, centered, total = (pooled[key] for key in ("levelMsePp2", "centeredMsePp2", "totalMsePp2"))
        models[method] = pooled | {"totalRmsePp": math.sqrt(total), "centeredRmsePp": math.sqrt(centered),
                                  "levelShareOfSquaredError": level / total if total else None,
                                  "centeredMseSkillVsFixedPath": 1 - centered / baseline if baseline else None}
    return {"formations": len(formations), "matched": sum(row["matched"] for row in formations),
            "fixedPathCenteredRmsePp": math.sqrt(baseline), "models": models}


def panel(windows, methods):
    details, without_largest = {}, []
    for window in sorted(windows, key=lambda item: item["formation"]):
        paired = window["paired"]
        if len(paired) < 2:
            continue
        day = window["formation"]
        largest = max(paired, key=lambda row: row["weight"])
        details[day] = {"terminal": window["terminal"], "eligible": window["eligible"],
                        "matchedWeightShare": window["weightCoverage"], **moments(paired, methods)}
        if len(paired) >= 3:
            without_largest.append(moments([row for row in paired if row is not largest], methods))
    return {"allMatched": pool(list(details.values()), methods),
            "withoutLargestEachFormation": pool(without_largest, methods), "byFormation": details}


def prepared_outcomes(rows, prices, ratio, horizon):
    prepared = []
    for row in rows:
        actual = prices[row["securityId"]]
        assert actual["formationClose"] == row["price"]
        prepared.append(row | {"observed": actual["observed"][str(horizon)], "indexRatio": ratio,
                                "forecasts": row["forecasts"][str(horizon)]})
    return prepared


def matched_window(formation, terminal, rows):
    matched = [row for row in rows if row["observed"] is not None]
    total_weight = sum(row["weight"] for row in rows)
    return {"formation": formation, "terminal": terminal, "eligible": len(rows), "paired": matched,
            "weightCoverage": sum(row["weight"] for row in matched) / total_weight if total_weight else None}


def forward(recovered, prices, ratio, reg, horizon):
    rules, views, inputs = recovered
    prepared = prepared_outcomes(views["recoveredHealth"], prices, ratio, horizon)
    windows = [matched_window(reg["formation"], reg["terminal"], prepared)]
    return forward_preflight(reg) | {"capitalizationCutUsd": inputs["capitalizationCutUsd"],
            "scope": "Wider health roster. Centering is an outcome diagnostic.",
            **panel(windows, rules["methods"])}


def registration_digest():
    return hashlib.sha256(REGISTER.read_bytes()).hexdigest()


def forward_preflight(reg):
    registration = json.loads(REGISTER.read_bytes())
    assert datetime.fromisoformat(registration["registeredAtUtc"]) < datetime.fromisoformat(reg["terminalCloseUtc"])
    return {"registrationSha256": registration_digest()}


def development(calendar_paths, december_2000, growth_forecast, historical):
    calendar = runpy.run_path(str(HERE / "valuation-research-company-calendar-evidence.py"))
    growth = runpy.run_path(str(HERE / "valuation-research-growth-scenarios.py"))
    ranges, read = calendar["RANGES"], calendar["READ"]
    registration = read(REGISTER)
    for file, digest in registration["inputs"].items():
        ranges["verified"](RESEARCH / file, digest)
    panels = calendar["comparison_panels"](*calendar_paths)
    output = {name: {"horizon": horizon, **panel(windows, BASELINE)} for name, (horizon, windows) in panels.items()}
    receipt = read(RESEARCH / "fair-value-december-2000-five-year-receipt.json")
    book = ranges["verified"](december_2000, receipt["objects"]["score.json"])
    older = [row | {"weight": row["capitalizationProxy"]} for row in book["rows"]
             if row["capitalizationProxy"] >= 100e9]
    year2000 = ranges["make_cohort"](book["formation"], book["terminal"], 5,
                                     [row | {"relativeActualToForecast": row["observed"]} for row in older])
    output["december2000FiveYear"] = {"horizon": 5, **panel([year2000], BASELINE)}
    growth_receipt = read(growth["RECEIPT"])
    sample = read(RESEARCH / "fair-value-operating-acceleration-registration.json")
    projected = ranges["verified"](growth_forecast, growth_receipt["objects"]["forecasts.json"])
    assert projected["registrationSha256"] == growth_receipt["registrationSha256"]
    groups = growth["TRIAL"]["development_windows"](projected, sample, historical)
    for horizon, dates in groups.items():
        windows = []
        for name, spec in sample["cohorts"].items():
            day = spec["formation"]
            if day not in dates:
                continue
            outcome = ranges["verified"](historical / name / "outcome.json", spec["development"]["files"]["outcome.json"])
            rows = [row | {"relativeActualToForecast": row["observed"]} for row in dates[day]]
            windows.append(ranges["make_cohort"](day, outcome["terminal"], horizon, rows))
        output[f"recoveredHealth{horizon}Year"] = {"horizon": horizon, **panel(windows, growth["METHODS"])}
    return {"registrationSha256": registration_digest(), "scope": "Historical development evidence", "panels": output}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    calendar_names = ("capped", "march", "january", "june", "june_audit", "older", "crisis", "legacy_forecast", "legacy_outcome")
    for name in (*calendar_names, "december_2000", "growth_forecast", "historical"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    print(json.dumps(development([getattr(args, name) for name in calendar_names],
                                 args.december_2000, args.growth_forecast, args.historical),
                     indent=2, sort_keys=True, allow_nan=False))
