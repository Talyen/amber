"""Compare operating-company valuation forecasts on common outcomes."""

import argparse
from collections import defaultdict
from datetime import datetime
import json
import math
from pathlib import Path
import runpy
import statistics

HERE = Path(__file__).resolve().parent
RANGES = runpy.run_path(str(HERE / "valuation-research-decision-ranges.py"))
READ, HASH, RESEARCH = (RANGES[k] for k in ("READ", "HASH", "RESEARCH"))
REGISTER = RESEARCH / "fair-value-operating-model-comparison-registration.json"
CONTROLS = ("fixed8", "fixed10", "upsideProtected")


def losses(rows, methods):
    weight = sum(row["weight"] for row in rows)
    values = {method: [(row["weight"], 100 * (row["forecasts"][method] - row["observed"]) / row["price"]) for row in rows]
              for method in methods}
    return {method: {"maePp": sum(w * abs(e) for w, e in errors) / weight,
                     "msePp2": sum(w * e * e for w, e in errors) / weight,
                     "biasPp": sum(w * e for w, e in errors) / weight} for method, errors in values.items()}


def pool(windows, methods):
    return {method: {"rmsePp": math.sqrt(statistics.fmean(row[method]["msePp2"] for row in windows)),
                     "maePp": statistics.fmean(row[method]["maePp"] for row in windows),
                     "biasPp": statistics.fmean(row[method]["biasPp"] for row in windows)} for method in methods}


def qualification(rows, methods, years, reference, discount):
    cutoff = (1 + reference) ** years / (1 - discount)
    winners = [r for r in rows if r["observed"] / r["price"] > r["indexRatio"] / (1 - discount)]
    others = [r for r in rows if r not in winners]
    winner_names = {r["name"] for r in winners}
    checks = {}
    for method in methods:
        selected = [r for r in rows if r["forecasts"][method] >= r["price"] * cutoff]
        scores = {r["name"]: r["forecasts"][method] / r["price"] for r in rows}
        concordant = 0
        for winner in winners:
            for other in others:
                higher, lower = scores[winner["name"]], scores[other["name"]]
                concordant += 0.5 if math.isclose(higher, lower, rel_tol=1e-12) else int(higher > lower)
        checks[method] = {"calls": len(selected), "hits": sum(r["name"] in winner_names for r in selected),
                          "winnerPairs": len(winners) * len(others), "correctOrder": concordant}
    return {"winners": len(winners), "byModel": checks}


def beats_controls(metrics, model, controls):
    return all(metrics[model][key] < min(metrics[m][key] for m in controls) for key in ("rmsePp", "maePp"))


def date_loss_bounds(window, method, control):
    """Bound paired loss differences for every nonnegative unresolved terminal price."""
    absolute, squared = [0.0, 0.0], [0.0, 0.0]
    squared_at_zero, squared_upper_slope = 0.0, 0.0
    all_rows = window["paired"] + window["unresolved"]
    total_weight = sum(row["weight"] for row in all_rows)
    for row in all_rows:
        weight = row["weight"] / total_weight
        scale = 100 / row["price"]
        a, b = (row["forecasts"][key] * scale for key in (method, control))
        difference = a - b
        if row["observed"] is None:
            span = weight * abs(difference)
            # The slope of (a-y)^2 - (b-y)^2 is -2(a-b).
            intercept = weight * difference * (a + b)
            absolute[0] -= span
            absolute[1] += span
            squared[0] += -math.inf if difference > 0 else intercept
            squared[1] += math.inf if difference < 0 else intercept
            squared_at_zero += intercept
            squared_upper_slope += max(0.0, -200 * weight * difference)
        else:
            actual = row["observed"] * scale
            absolute_delta = weight * (abs(a - actual) - abs(b - actual))
            squared_delta = weight * difference * (a + b - 2 * actual)
            squared_at_zero += squared_delta
            for i in (0, 1):
                absolute[i] += absolute_delta
                squared[i] += squared_delta
    return {"maePp": absolute, "msePp2": squared, "mseAtZero": squared_at_zero, "mseUpperSlope": squared_upper_slope}


def coverage_bounds(windows, methods, cutoff, detection, winners, controls=CONTROLS):
    unresolved = [row for window in windows for row in window["unresolved"]]
    report = {}
    for method in methods:
        calls, hits = (detection[method][key] for key in ("calls", "hits"))
        unresolved_calls = sum(row["forecasts"][method] >= row["price"] * cutoff for row in unresolved)
        full_calls = calls + unresolved_calls
        unresolved_non_calls = len(unresolved) - unresolved_calls
        min_recall_denominator = winners + unresolved_non_calls
        max_recall_denominator = winners + unresolved_calls
        minimum_recall = hits / min_recall_denominator if min_recall_denominator else (1 if unresolved_calls else None)
        maximum_recall = (hits + unresolved_calls) / max_recall_denominator if max_recall_denominator else (
            0 if unresolved_non_calls else None)
        report[method] = {
            "allEligibleCalls": full_calls, "unresolvedCalls": unresolved_calls,
            "precisionBounds": [hits / full_calls, (hits + unresolved_calls) / full_calls] if full_calls else None,
            "recallBounds": [minimum_recall, maximum_recall],
            "pairedLossDifferenceVsControls": {},
        }
        for control in controls:
            if method == control:
                continue
            bounds = [date_loss_bounds(window, method, control) for window in windows]
            difference = {
                key: [None if not math.isfinite(limit) else limit for limit in (
                    statistics.fmean(date[key][0] for date in bounds), statistics.fmean(date[key][1] for date in bounds),
                )] for key in ("maePp", "msePp2")}
            at_zero = statistics.fmean(date["mseAtZero"] for date in bounds)
            slope = statistics.fmean(date["mseUpperSlope"] for date in bounds)
            difference["smallestMissingPriceMultiplePermittingMseTieOrLoss"] = (
                0.0 if at_zero >= 0 else (-at_zero / slope if slope else None))
            report[method]["pairedLossDifferenceVsControls"][control] = difference
    return {"unresolvedCompanyObservations": len(unresolved),
            "unresolvedByFormation": {window["formation"]: [row["name"] for row in window["unresolved"]]
                                      for window in windows if window["unresolved"]}, "methods": report}


def capital_weighted_calls(windows, methods, horizon, reference, discount):
    cutoff = (1 + reference) ** horizon / (1 - discount)
    weighted = []
    for rows in windows:
        total = sum(row["weight"] for row in rows)
        weighted.extend((row, row["weight"] / total) for row in rows)
    matched = [(row, weight) for row, weight in weighted if row["observed"] is not None]
    unresolved = [(row, weight) for row, weight in weighted if row["observed"] is None]
    winners = [(row, weight) for row, weight in matched
               if row["observed"] > row["price"] * row["indexRatio"] / (1 - discount)]
    winner_weight = sum(weight for _, weight in winners)
    missing_weight = sum(weight for _, weight in unresolved)
    date_weight = sum(bool(rows) for rows in windows)
    report = {}
    for method in methods:
        def selected_weight(rows):
            return sum(weight for row, weight in rows if row["forecasts"][method] >= row["price"] * cutoff)
        hits = selected_weight(winners)
        calls = selected_weight(matched)
        unknown_calls = selected_weight(unresolved)
        declared_call_weight = calls + unknown_calls
        lower_recall_weight = winner_weight + (missing_weight - unknown_calls)
        upper_recall_weight = winner_weight + unknown_calls
        lower_recall = hits / lower_recall_weight if lower_recall_weight else (1 if unknown_calls else None)
        upper_recall = (hits + unknown_calls) / upper_recall_weight if upper_recall_weight else (0 if missing_weight else None)
        report[method] = {
            "matchedPrecision": hits / calls if calls else None,
            "matchedRecall": hits / winner_weight if winner_weight else None,
            "precisionBounds": [hits / declared_call_weight, (hits + unknown_calls) / declared_call_weight] if declared_call_weight else None,
            "recallBounds": [lower_recall, upper_recall],
            "calledCapitalWeight": declared_call_weight / date_weight if date_weight else None,
        }
    winner_capital_by_issuer = defaultdict(float)
    for row, weight in winners:
        winner_capital_by_issuer[row["issuerId"]] += weight
    largest_winner = max(winner_capital_by_issuer, key=winner_capital_by_issuer.get, default=None)
    return {"formationDates": date_weight, "companyObservations": len(weighted), "verifiedOutcomes": len(matched),
            "distinctIssuers": len({row["issuerId"] for row, _ in weighted}), "observedWinningOutcomes": len(winners),
            "distinctWinningIssuers": len(winner_capital_by_issuer),
            "outcomeCapitalCoverage": sum(weight for _, weight in matched) / date_weight if date_weight else None,
            "largestWinnerIssuerId": largest_winner,
            "largestIssuerShareOfObservedWinnerCapital": winner_capital_by_issuer[largest_winner] / winner_weight if largest_winner else None,
            "methods": report}


def compare(date_windows, years, methods, reference, discount):
    windows, metrics = [], []
    for window in sorted(date_windows, key=lambda w: w["formation"]):
        rows = window["paired"]
        assert len(rows) + len(window["unresolved"]) == window["eligible"]
        assert all(all(math.isfinite(r["forecasts"][m]) and r["forecasts"][m] > 0 for m in methods)
                   for r in rows + window["unresolved"])
        measured = losses(rows, methods)
        metrics.append(measured)
        date_metrics = pool([measured], methods)
        windows.append({"formation": window["formation"], "terminal": window["terminal"],
                        "eligible": window["eligible"], "matched": len(rows), "weightCoverage": window["weightCoverage"],
                        "metrics": date_metrics, **qualification(rows, methods, years, reference, discount)})
    headline = pool(metrics, methods)
    controls = CONTROLS
    challengers = [m for m in methods if m not in controls]
    passes = {m: {"full": beats_controls(headline, m, controls), "withoutEachDate": [], "withoutEachIssuer": []}
              for m in challengers}
    sensitivity = {}
    for i, held in enumerate(windows):
        after = pool(metrics[:i] + metrics[i + 1:], methods)
        sensitivity[held["formation"]] = min(methods, key=lambda method: after[method]["rmsePp"])
        for m in challengers:
            if beats_controls(after, m, controls):
                passes[m]["withoutEachDate"].append(held["formation"])
    issuer_names = {r["name"] for w in date_windows for r in w["paired"]}
    date_paired = [w["paired"] for w in date_windows]
    issuer_sensitivity = {m: 0 for m in methods}
    for issuer in sorted(issuer_names):
        remaining = [[r for r in rows if r["name"] != issuer] for rows in date_paired]
        pooled = pool([losses(rows, methods) for rows in remaining if rows], methods)
        issuer_sensitivity[min(methods, key=lambda method: pooled[method]["rmsePp"])] += 1
        for m in challengers:
            if beats_controls(pooled, m, controls):
                passes[m]["withoutEachIssuer"].append(issuer)
    detection = {}
    winners = sum(row["winners"] for row in windows)
    for method in methods:
        summaries = [row["byModel"][method] for row in windows]
        calls, hits, pairs, ordered = (sum(x[key] for x in summaries) for key in ("calls", "hits", "winnerPairs", "correctOrder"))
        detection[method] = {"calls": calls, "hits": hits, "falseCalls": calls - hits, "missedWinners": winners - hits,
                             "precision": hits / calls if calls else None, "recall": hits / winners if winners else None,
                             "withinDateWinnerOrdering": ordered / pairs if pairs else None}
    return {"formationDates": len(windows), "pairedCompanyObservations": sum(w["matched"] for w in windows),
            "distinctTickers": len(issuer_names), "majorIndexWinners": winners, "metrics": headline,
            "bestRmse": min(methods, key=lambda method: headline[method]["rmsePp"]),
            "bestMae": min(methods, key=lambda method: headline[method]["maePp"]),
            "rmseWinnerWithoutEachDate": sensitivity, "rmseWinnerCountsWithoutEachIssuer": issuer_sensitivity,
            "beatsLeadAndBothFixedControlsOnBothErrors": passes, "companyCalls": detection,
            "unresolvedOutcomeBounds": coverage_bounds(date_windows, methods, (1 + reference) ** years / (1 - discount),
                                                       detection, winners), "windows": windows}


def frozen_trials(capped, march, trial):
    def read_freeze(name, path):
        receipt = READ(RESEARCH / f"fair-value-broad-{name}-freeze.json")
        return receipt, RANGES["verified"](path, receipt["objects"]["forecast.json"])

    december_receipt, december = read_freeze("december-2021", capped / "broad/december-forecast.json")
    march_receipt, march_book = read_freeze("march-2020", march / "forecast.json")
    cap_receipt = READ(RESEARCH / "fair-value-capped-transfer-receipt.json")
    cap_book = RANGES["verified"](capped / "report.json", cap_receipt["objects"]["report.json"])["forwardForecasts"]
    assert cap_book["originalForecastSha256"] == december_receipt["objects"]["forecast.json"]
    assert december["formation"] == cap_book["formation"] and december["terminal"] == cap_book["terminal"]
    assert datetime.fromisoformat(cap_receipt["frozenAtUtc"]) < datetime.fromisoformat(cap_book["scheduledCloseUtc"])
    assert datetime.fromisoformat(march_receipt["frozenAtUtc"]) < datetime.fromisoformat(march_receipt["terminalCloseUtc"])
    checks = []
    prepared = RANGES["CAPS"]["prepared"]
    for book, rows, years, forecast_hash in (
        (december, cap_book["rows"], 5, cap_receipt["objects"]["report.json"]),
        (march_book, [r for r in march_book["rows"] if r["eligible"]], 7, march_receipt["objects"]["forecast.json"]),
    ):
        by_id = {r["securityId"]: r for r in rows}
        assert len(rows) == len(by_id) == sum(r["eligible"] for r in book["rows"])
        h = str(years)
        for original in book["rows"]:
            if not original["eligible"]:
                continue
            stored = by_id[original["securityId"]]
            assert all(stored[field] == original[field] for field in ("issuerId", "price", "weight"))
            estimate = prepared(original, years, trial)["forecasts"][h]
            assert all(estimate[m] == stored["forecasts"][h][m] for m in trial)
        checks.append({"formation": book["formation"], "terminal": book["terminal"], "horizon": years,
                       "frozenObjectSha256": forecast_hash, "healthyCompanies": len(rows),
                       "atLeast100B": sum(r["weight"] >= 100e9 for r in rows), "scoredHere": False})
    return checks


def run(capped, march, diluted, crisis):
    rules = READ(REGISTER)
    range_rules = RANGES["verified"](RANGES["REGISTRATION"], rules["rangeRegistrationSha256"])
    decision = RANGES["verified"](RANGES["SNAPSHOT"], range_rules["snapshotSha256"])
    reference, discount = decision["benchmarkRates"][0], decision["discount"]
    trial = READ(RANGES["CAPS"]["REGISTER"])["candidates"]
    groups = defaultdict(list)
    for window in RANGES["modern_cohorts"](capped, march, reference, range_rules["modernMinimumCapitalization"], trial):
        groups[window["horizon"]].append(window)
    groups[7] = list(RANGES["legacy_cohorts"](diluted, crisis, reference, range_rules["olderMinimumCapitalization"]))
    return {"role": rules["role"], "registrationSha256": HASH(REGISTER.read_bytes()),
            "rangeRegistrationSha256": rules["rangeRegistrationSha256"], "referenceRate": reference, "discount": discount,
            "horizons": {h: compare(windows, h, rules["methods"], reference, discount) for h, windows in sorted(groups.items())},
            "frozenProspectiveComparisons": frozen_trials(capped, march, trial)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for label in ("capped", "march", "diluted", "crisis"):
        parser.add_argument(label, type=Path)
    parser.add_argument("--by-formation", action="store_true", help="include the full per-formation results")
    args = parser.parse_args()
    result = run(args.capped, args.march, args.diluted, args.crisis)
    if not args.by_formation:
        for horizon in result["horizons"].values():
            del horizon["windows"]
    print(json.dumps(result, indent=2, allow_nan=False))
