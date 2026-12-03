"""Compare simple combinations of frozen large-company valuation forecasts."""

import argparse
from collections import defaultdict
import json
import math
from pathlib import Path
import runpy
import statistics

import numpy as np

SCRIPTS = Path(__file__).resolve().parent
BROAD = runpy.run_path(str(SCRIPTS / "valuation-research-broad-operating.py"))
RESEARCH = BROAD["RESEARCH"]
REGISTRATION = RESEARCH / "fair-value-combination-registration.json"
READ, HASH = BROAD["READ"], BROAD["HASH"]
LEAD, GROWTH, BLEND = BROAD["LEAD"], BROAD["GARP"], BROAD["BLEND"]
QUARTER, SALES = "quarterGrowthBlend", "salesWeightedBlend"


def read_sources(directory, rules):
    result = {}
    for name, digest in rules["objects"].items():
        path = directory / name
        assert HASH(path.read_bytes()) == digest, name
        result[name] = path if path.suffix == ".csv" else READ(path)
    return result


def sales_share(row):
    current, prior = (row["facts"][key] for key in ("current", "prior"))
    sales = math.log((current["revenue"] / current["days"]) / (prior["revenue"] / prior["days"]))
    margin = math.log((current["operatingIncome"] / current["revenue"]) / (prior["operatingIncome"] / prior["revenue"]))
    reduction = -row["shareEvidence"]["logShareGrowth"]
    numerator = max(0, sales)
    total = numerator + max(0, margin) + max(0, reduction)
    return numerator / total if total else 0.0


def combinations(row, horizon):
    base = row["forecasts"][str(horizon)]
    growth, lead = base[GROWTH], base[LEAD]
    adjustment = growth - lead
    return {key: base[key] for key in ("fixed8", "fixed10", LEAD, GROWTH)} | {
        BLEND: statistics.fmean((lead, growth)),
        QUARTER: lead + 0.25 * adjustment,
        SALES: lead + 0.5 * sales_share(row) * adjustment,
    }


def adjusted_rows(rows, horizon):
    return [row | {"forecasts": {str(horizon): combinations(row, horizon)}} for row in rows]


def price_windows(raw):
    book = raw["broad-forecast.json"]
    baseline = [window for window in raw["broad-prices.json"]["windows"] if window["priceEvidence"] == "verified"]
    extensions = raw["five-year-prices.json"]["windows"]
    for window in baseline + extensions:
        start, end, horizon = (window[key] for key in ("formation", "through", "horizon"))
        cases = {row["securityId"]: row for row in window["observations"]}
        rows = book["cohorts"][start]
        assert set(cases) == {row["securityId"] for row in rows}
        yield start, end, horizon, window["priceEvidence"], rows, cases
    december = raw["december-forecast.json"]
    evaluation = raw["december-three-year-score.json"]
    assert december["formation"] == evaluation["formation"] and evaluation["horizon"] == 3
    status = {row["securityId"]: row for row in evaluation["cases"]}
    rows = [row | {"ticker": status.get(row["securityId"], {}).get("ticker") or row["securityId"]}
            for row in december["rows"]]
    cases = {row["securityId"]: {"formationClose": row["price"], "marketCap": row["weight"],
                                 "observed": {"3": status.get(row["securityId"], {}).get("observedPrice")}}
             for row in rows}
    yield december["formation"], evaluation["terminal"], 3, evaluation["scope"], rows, cases


def grid_settings(rules):
    raw = rules["sensitivityGrid"]
    grid = np.array([(w, tilt, cap if cap is not None else np.inf)
                     for w in raw["baseGrowthWeights"] for tilt in raw["salesWeightTilts"]
                     for cap in raw["absoluteAdjustmentCapsInFormationPriceUnits"]])
    return grid


def score_grid(grid, rows, prices, horizon):
    measured = [row for row in rows if prices[row["securityId"]]["observed"][str(horizon)] is not None]
    assert measured
    estimate = [row["forecasts"][str(horizon)] for row in measured]
    starting = np.array([row["price"] for row in measured])
    weights = np.array([row["weight"] for row in measured])
    quality = np.array([sales_share(row) for row in measured])
    lead = np.array([r[LEAD] for r in estimate]) / starting
    delta = np.array([r[GROWTH] for r in estimate]) / starting - lead
    observed = np.array([prices[r["securityId"]]["observed"][str(horizon)] for r in measured]) / starting
    # The tilt moves weight toward or away from the sales component. The cap
    # limits any change from the lead in units of the original share price.
    allocations = np.clip(grid[:, [0]] + grid[:, [1]] * (quality - 0.5), 0, 1)
    values = lead + np.clip(allocations * delta, -grid[:, [2]], grid[:, [2]])
    errors = 100 * (values - observed)
    return np.average(np.abs(errors), axis=1, weights=weights), np.average(errors ** 2, axis=1, weights=weights)


def grid_summary(grid, trials):
    means = np.mean([entry["losses"] for entry in trials], axis=0)
    mae, mse = means
    threshold = ["fixed8", "fixed10", LEAD]
    tolerant = 1e-9
    lower_both = np.ones(len(grid), dtype=bool)
    for entry in trials:
        observed_mae, observed_mse = entry["losses"]
        metrics = entry["metrics"]
        lower_both &= observed_mae < min(metrics[m]["maePp"] for m in threshold) - tolerant
        lower_both &= observed_mse < min(metrics[m]["rmsePp"] ** 2 for m in threshold) - tolerant

    def selected(index):
        weight, tilt, cap = grid[index]
        return {"baseGrowthWeight": float(weight), "salesWeightTilt": float(tilt),
                "adjustmentCap": float(cap) if math.isfinite(cap) else None,
                "meanAbsoluteErrorPp": float(mae[index]), "rootMeanSquaredErrorPp": math.sqrt(float(mse[index]))}

    return {"settingsTested": len(grid), "beatsLeadAndBothFixedControlsOnBothErrorsEveryWindow": int(sum(lower_both)),
            "minimumDevelopmentMae": selected(np.argmin(mae)), "minimumDevelopmentRmse": selected(np.argmin(mse))}


def grouped(windows, trials, grid):
    result = {}
    for key, members in windows.items():
        horizon, cap = key
        reports = [x["report"] for x in members]
        methods = reports[0]["metrics"].keys()
        averages = {}
        for model in methods:
            averages[model] = {
                "maePp": statistics.fmean(r["metrics"][model]["maePp"] for r in reports),
                "rmsePp": math.sqrt(statistics.fmean(r["metrics"][model]["rmsePp"] ** 2 for r in reports)),
                "calls": {field: sum(r["calls"][model][field] for r in reports)
                          for field in ("resolved", "unresolved", "hits")},
                "majorWinnerRanking": statistics.fmean(r["winnerRankedAboveOther"][model] for r in reports
                                                       if r["winnerRankedAboveOther"][model] is not None),
            }
        result[f"{horizon}yAtLeast{cap}"] = {"formations": len(reports), "matched": sum(r["matched"] for r in reports),
                                            "majorIndexWinners": sum(r["majorIndexWinners"] for r in reports),
                                            "averages": averages, "developmentGrid": grid_summary(grid, trials[key]),
                                            "windows": members}
    return result


def score(raw, rules):
    index = BROAD["V"]["market_closes"](raw["sp500.csv"])
    methods = tuple(rules["future"]["forecasts"])
    windows, trials = defaultdict(list), defaultdict(list)
    grid = grid_settings(rules)
    for start, end, horizon, evidence, rows, prices in price_windows(raw):
        assert horizon in rules["testedHorizonYears"]
        for cap in rules["capitalizationCutsUsd"]:
            full = [r for r in rows if r["eligibleBeforeHealthScreen"] and r["weight"] >= cap]
            healthy = [r for r in full if r["eligible"]]
            report = BROAD["matched_metrics"](adjusted_rows(healthy, horizon), prices, horizon, index[end] / index[start],
                                              methods=methods)
            full_report = BROAD["matched_metrics"](adjusted_rows(full, horizon), prices, horizon, index[end] / index[start],
                                                   methods=methods)
            key = (horizon, cap)
            windows[key].append({"formation": start, "terminal": end, "priceEvidence": evidence, "report": report,
                                 "beforeHealthScreen": {field: full_report[field] for field in
                                                        ("eligible", "matched", "matchedEligibleWeightShare")}})
            trials[key].append({"metrics": report["metrics"], "losses": score_grid(grid, healthy, prices, horizon)})
    return grouped(windows, trials, grid)


def forecasts(raw, rules, forward):
    cutoff = min(rules["capitalizationCutsUsd"])
    if forward:
        source = raw["december-forecast.json"]
        day = source["formation"]
        rows = [r for r in source["rows"] if r["eligible"] and r["weight"] >= cutoff]
        horizon = [rules["future"]["horizon"]]
    else:
        source = raw["november-screen.json"]
        day = source["formation"]
        rows = [r for r in source["book"]["rows"] if r["screenHealth"]["pass"] and r["signals"]
                and r["signals"]["revenueGrowth"] > 0 and r["weight"] >= cutoff and r["forecasts"]["5"][GROWTH] is not None]
        horizon = rules["forecastHorizonYears"]
    return {"formation": day, "rows": [{key: r[key] for key in ("ticker", "securityId", "issuerId", "price", "weight", "name")} |
                                        {"salesGrowthShare": sales_share(r),
                                         "forecasts": {str(h): combinations(r, h) for h in horizon}} for r in rows]}


def run(directory):
    rules = READ(REGISTRATION)
    raw = read_sources(directory, rules)
    forward = forecasts(raw, rules, True)
    assert forward["formation"] == rules["future"]["formation"]
    return {"registrationSha256": HASH(REGISTRATION.read_bytes()),
            "development": score(raw, rules), "liveResearch": forecasts(raw, rules, False),
            "forwardForecasts": dict(rules["future"]) | forward | {
                 "originalForecastSha256": rules["objects"]["december-forecast.json"]}}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sources", type=Path)
    args = parser.parse_args()
    print(json.dumps(run(args.sources), indent=2, sort_keys=True, allow_nan=False))
