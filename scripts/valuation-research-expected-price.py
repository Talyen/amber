"""Compare expected-price forecasts with cap-weighted squared error."""

import argparse
from collections import defaultdict
import json
import math
from pathlib import Path
import runpy
import statistics

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research" / "valuation"
REGISTRATION = RESEARCH / "fair-value-expected-price-registration.json"
OP = runpy.run_path(str(ROOT / "scripts/valuation-research-operating-per-share.py"))
PRIOR = OP["PRIOR"]
READ, HASH = PRIOR["READ"], PRIOR["HASH"]
METHODS = ("fixed8", "fixed10", "fixed12", "pricedGrowth", "revenueAndMargins", "upsideProtected",
           "squaredFit", "scenarioMean", "scenarioMeanAt12")


def restored_book(path, receipt):
    return PRIOR["frozen_file"](path, receipt, "forecast.json")


def samples(book, realized, additions):
    result = {}
    forecast = book["formations"]
    for (day, h, ticker), actual in realized.items():
        result.setdefault((day, h), {})[ticker] = actual
    for report, frozen in additions:
        day = report["formation"]
        assert day == frozen["formation"] and day not in forecast
        forecast[day] = frozen["eligible"]
        for outcome in report["windows"]:
            result[(day, outcome["horizon"])] = {row["ticker"]: row["actual"] for row in outcome["outcomes"]}
    by_date = {}
    for (day, horizon), marks in sorted(result.items()):
        members = forecast[day]
        assert len(members) == len(marks) and set(marks) == {row["ticker"] for row in members}
        compared = [(row, marks[row["ticker"]]) for row in members if marks[row["ticker"]] is not None]
        by_date[(day, horizon)] = {"rows": members, "matched": compared}
    return forecast, by_date


def parameters(windows, rules, pricing):
    grid = np.asarray(list(OP["combinations"](pricing)))
    rates = rules["marketBaseRates"]
    losses = {}
    for (day, h), sample in windows.items():
        if day not in rules["fitFormations"]:
            continue
        measured = sample["matched"]
        rows, actual = zip(*measured)
        weights = np.array([row["weight"] for row in rows])
        price_ratios = np.array([close / row["price"] for row, close in measured])
        matrix = OP["ratios"](grid, rows, h, pricing, 0.0)
        loss = [(np.average((matrix * (1 + rate) ** h - price_ratios) ** 2, axis=1, weights=weights))
                for rate in rates]
        losses.setdefault(day, []).append(np.vstack(loss))
    assert set(losses) == set(rules["fitFormations"])
    loss = np.mean([np.mean(item, axis=0) for item in losses.values()], axis=0)
    rate_index, parameter_index = np.unravel_index(np.argmin(loss), loss.shape)
    recipe = dict(zip(OP["TERMS"], grid[parameter_index].tolist()))
    return {"settingsTested": int(loss.size), "rate": rates[rate_index], "coefficients": recipe,
            "fitRootMeanSquaredErrorPp": math.sqrt(float(loss[rate_index, parameter_index])) * 100}


def forecast_all(forecast, recipe, rules, pricing):
    grid = np.array([[recipe["coefficients"][name] for name in OP["TERMS"]]])
    result = {}
    for day, rows in forecast.items():
        prices = {h: OP["ratios"](grid, rows, h, pricing, recipe["rate"])[0] for h in pricing["horizons"]}
        rebuilt = []
        for i, row in enumerate(rows):
            p = row["price"]
            values = {}
            for h in pricing["horizons"]:
                old = row["forecasts"][str(h)]
                mean = sum(weight * old[name] for name, weight in rules["meanBlendWeights"].items())
                variants = {**old, "fixed12": p * 1.12 ** h, "squaredFit": p * float(prices[h][i]),
                            "scenarioMean": mean, "scenarioMeanAt12": mean * (1.12 / 1.10) ** h}
                values[str(h)] = {key: variants[key] for key in METHODS}
            rebuilt.append({k: v for k, v in row.items() if k != "forecasts"} | {"forecasts": values})
        result[day] = rebuilt
    return result


def loss_summary(rows, methods=METHODS):
    weight = sum(row["weight"] for row in rows)
    return {name: {
        "msePpSquared": sum(row["weight"] * row["errors"][name] ** 2 for row in rows) / weight,
        "absoluteErrorPp": sum(row["weight"] * abs(row["errors"][name]) for row in rows) / weight,
        "signedErrorPp": sum(row["weight"] * row["errors"][name] for row in rows) / weight,
    } for name in methods}


def window_metrics(forecast, windows, methods=METHODS):
    reports = []
    for (day, horizon), sample in windows.items():
        predicted = {row["ticker"]: row for row in forecast[day]}
        rows = []
        for row, actual in sample["matched"]:
            estimate = {name: predicted[row["ticker"]]["forecasts"][str(horizon)][name] for name in methods}
            residual = {name: 100 * (price - actual) / row["price"] for name, price in estimate.items()}
            rows.append({"ticker": row["ticker"], "weight": row["weight"], "quote": row["price"],
                         "actual": actual, "estimates": estimate, "errors": residual})
        largest = max(rows, key=lambda row: row["weight"])["ticker"]
        weight = sum(row["weight"] for row in rows)
        full_weight = sum(row["weight"] for row in sample["rows"])
        reports.append({"formation": day, "horizon": horizon, "eligible": len(sample["rows"]), "matched": len(rows),
                        "qualifiedWeightShare": weight / full_weight, "largestTicker": largest,
                        "metrics": loss_summary(rows, methods),
                        "withoutLargest": loss_summary([row for row in rows if row["ticker"] != largest], methods),
                        "withoutNvidia": loss_summary([row for row in rows if row["ticker"] != "NVDA"], methods),
                        "rows": rows})
    return reports


def aggregate(reports, metric, methods=METHODS):
    buckets = defaultdict(list)
    for row in reports:
        buckets[row["formation"]].append(row[metric])
    average = {name: {key: statistics.fmean(
        statistics.fmean(window[name][key] for window in members) for members in buckets.values()
    ) for key in ("msePpSquared", "absoluteErrorPp", "signedErrorPp")} for name in methods}
    for summary in average.values():
        summary["rootMeanSquaredErrorPp"] = math.sqrt(summary["msePpSquared"])
    return {"formationCount": len(buckets), "windowCount": len(reports), "scores": average}


def contributors(reports, model):
    counts = defaultdict(int)
    for w in reports:
        counts[w["formation"]] += 1
    differences = []
    for w in reports:
        total = sum(row["weight"] for row in w["rows"])
        for row in w["rows"]:
            group_weight = row["weight"] / (total * len(counts) * counts[w["formation"]])
            candidate_error = row["errors"][model]
            reference_error = row["errors"]["upsideProtected"]
            differences.append({"formation": w["formation"], "horizon": w["horizon"], "ticker": row["ticker"],
                                "formationClose": row["quote"], "actual": row["actual"],
                                "candidate": row["estimates"][model], "lead": row["estimates"]["upsideProtected"],
                                "contributionToSquaredErrorDeltaPpSquared": group_weight *
                                (candidate_error ** 2 - reference_error ** 2)})
    by_issuer = defaultdict(float)
    for row in differences:
        by_issuer[row["ticker"]] += row["contributionToSquaredErrorDeltaPpSquared"]
    ranked = sorted(by_issuer.items(), key=lambda item: (-abs(item[1]), item[0]))
    return {"largestTerms": sorted(differences, key=lambda row: -abs(row["contributionToSquaredErrorDeltaPpSquared"]))[:8],
            "netDeltaPpSquared": sum(by_issuer.values()), "largestIssuerContributions": dict(ranked[:8])}


def dcf_comparisons(reports):
    original = READ(RESEARCH / "fair-value-additional-five-year-score.json")["windows"]
    comparison = []
    for outcome in original:
        dcf = outcome["dcfComparison"]
        day = outcome["formation"]
        missing = {row["ticker"] for row in dcf["qualifiedPricesWithoutDcf"]}
        common = next(row for row in reports if row["formation"] == day and row["horizon"] == 5)
        rows = [row for row in common["rows"] if row["ticker"] not in missing]
        score = loss_summary(rows)
        assert len(rows) == dcf["matched"]["issuers"]
        assert math.isclose(sum(row["weight"] for row in rows), dcf["matchedMarketCap"])
        controls = dcf["matched"]["rmsePp"]
        assert math.isclose(math.sqrt(score["fixed10"]["msePpSquared"]), controls["fixed10"])
        comparison.append({"formation": day, "matched": len(rows),
                           "amberDcfRmsePp": controls["amberDcf"], "marketAnchoredDcfRmsePp": controls["marketAnchoredDcf"],
                           "forecastsRmsePp": {name: math.sqrt(s["msePpSquared"]) for name, s in score.items()}})
    return comparison


def freeze_next_test(candidates, rules, registration):
    trial = rules["futureTest"]
    day = trial["formation"]
    horizon = trial["horizon"]
    original = READ(RESEARCH / "fair-value-december-2021-forward-review-freeze.json")
    rows = []
    for item in candidates[day]:
        predictions = item["forecasts"][str(horizon)]
        rows.append({key: item[key] for key in ("ticker", "issuerId", "securityId", "weight", "price")} |
                    {"forecasts": {name: predictions[name] for name in trial["comparisons"]}})
    assert len(rows) == original["upcomingValidation"]["eligible"]
    assert trial["scheduledCloseUtc"] == original["upcomingValidation"]["scheduledCloseUtc"]
    return {**trial, "registrationSha256": HASH(registration.read_bytes()),
            "existingForecastSha256": original["objects"]["forecast.json"], "rows": rows}


def validation_inputs(directory):
    """Restore the common operating-model observations and their dated forecasts."""
    historical = (directory / "earlier", directory / "later", directory / "five", directory / "priced-forecasts.json",
                  directory / "march-2020-forecast.json", directory / "september-2003-forecasts.json")
    _, outcomes = PRIOR["issuer_inputs"](*historical)
    book = PRIOR["frozen_file"](directory / "operating-forecasts.json", "fair-value-operating-per-share-freeze.json", "forecasts.json")
    additions = []
    for year, suffix in (("2020", ""), ("2021", "-three-year")):
        prefix = f"fair-value-december-{year}-forward-review"
        frozen = restored_book(directory / f"december-{year}-forecast.json", prefix + "-freeze.json")
        additions.append((READ(RESEARCH / (prefix + suffix + "-score.json")), frozen))
    forecast, windows = samples(book, outcomes, additions)
    prior_file = directory / "earlier" / "forecasts.json"
    assert HASH(prior_file.read_bytes()) == READ(RESEARCH / "fair-value-earnings-power-archive.json")["objects"]["forecasts.json"]
    return READ(prior_file), windows, READ(OP["REGISTRATION"]), forecast, additions[0][1], additions[1][1]


def run(history_inputs, operating, dec20, dec21, registration=REGISTRATION):
    rules = READ(registration)
    for file, digest in rules["evidence"].items():
        assert HASH((RESEARCH / file).read_bytes()) == digest
    main = PRIOR["frozen_file"](operating, "fair-value-operating-per-share-freeze.json", "forecasts.json")
    _, known = PRIOR["issuer_inputs"](*history_inputs)
    additions = []
    for name, file, suffix in (("2020", dec20, ""), ("2021", dec21, "-three-year")):
        prefix = f"fair-value-december-{name}-forward-review"
        additions.append((READ(RESEARCH / (prefix + suffix + "-score.json")), restored_book(file, prefix + "-freeze.json")))
    forecast, windows = samples(main, known, additions)
    pricing = READ(OP["REGISTRATION"])
    result = parameters(windows, rules, pricing)
    candidates = forecast_all(forecast, result, rules, pricing)
    reports = window_metrics(candidates, windows)
    by_horizon = {str(h): [row for row in reports if row["horizon"] == h] for h in pricing["horizons"]}
    by_date = sorted(forecast)
    report = {
        "role": rules["role"], "registrationSha256": HASH(registration.read_bytes()),
        "squaredLossFit": result, "all": aggregate(reports, "metrics"),
        "withoutLargest": aggregate(reports, "withoutLargest"),
        "withoutNvidia": aggregate(reports, "withoutNvidia"),
        "byHorizon": {h: aggregate(block, "metrics") for h, block in by_horizon.items()},
        "withoutLargestByHorizon": {h: aggregate(block, "withoutLargest") for h, block in by_horizon.items()},
        "withoutNvidiaByHorizon": {h: aggregate(block, "withoutNvidia") for h, block in by_horizon.items()},
        "outsideFit": aggregate([w for w in reports if w["formation"] not in rules["fitFormations"]], "metrics"),
        "leaveOneFormationOut": {day: {
            model: score["rootMeanSquaredErrorPp"] for model, score in
            aggregate([w for w in reports if w["formation"] != day], "metrics")["scores"].items()
        } for day in by_date},
        "largestDifferencesVsLead": {model: contributors(reports, model) for model in ("squaredFit", "scenarioMean", "scenarioMeanAt12")},
        "matchedDcfComparisons": dcf_comparisons(reports),
        "decision": "Keep the absolute-error lead. Register the higher-rate scenario blend as a separate five-year expected-price comparison.",
        "windows": [{k: v for k, v in w.items() if k != "rows"} for w in reports],
        "limitation": rules["limitation"],
    }
    frozen = {"role": rules["role"], "registrationSha256": report["registrationSha256"], "squaredLossFit": result,
              "formations": {day: [{k: row[k] for k in ("ticker", "issuerId", "securityId", "price", "weight", "forecasts")}
                                    for row in rows] for day, rows in candidates.items()}}
    return report, frozen, freeze_next_test(candidates, rules, registration)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    for name in ("earlier", "later", "five", "priced", "march", "oldest", "operating", "dec20", "dec21"):
        cli.add_argument(name, type=Path)
    cli.add_argument("--forecast", type=Path)
    cli.add_argument("--next-test", type=Path)
    args = cli.parse_args()
    paths = (args.earlier, args.later, args.five, args.priced, args.march, args.oldest)
    report, frozen, next_test = run(paths, args.operating, args.dec20, args.dec21)
    if args.forecast is not None:
        args.forecast.write_text(json.dumps(frozen, indent=2) + "\n")
    if args.next_test is not None:
        args.next_test.write_text(json.dumps(next_test, indent=2) + "\n")
    print(json.dumps(report, indent=2))
