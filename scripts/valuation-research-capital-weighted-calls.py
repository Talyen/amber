"""Measure which frozen company calls cover the largest winners."""

import argparse
import json
from statistics import mean
from pathlib import Path
import runpy

HERE = Path(__file__).resolve().parent
ENGINE = runpy.run_path(str(HERE / "valuation-research-operating-model-comparison.py"))
READ, HASH, RESEARCH, RANGES = (ENGINE[key] for key in ("READ", "HASH", "RESEARCH", "RANGES"))
REGISTER = RESEARCH / "fair-value-capital-weighted-calls-registration.json"
BLENDS = ("leadAndGrowthAverage", "equalBlendCappedAt40Pct")


def summarize(windows, method_names, horizon, reference, discount, cap):
    return ENGINE["capital_weighted_calls"](
        [[row for row in rows if row["weight"] >= cap] for rows in windows], method_names, horizon, reference, discount)


def sensitivity(windows, horizon, reference, discount):
    issuers = sorted({row["issuerId"] for rows in windows for row in rows})
    result = {}
    for issuer in issuers:
        cohort = [[row for row in rows if row["issuerId"] != issuer] for rows in windows]
        endpoints = ENGINE["capital_weighted_calls"](cohort, BLENDS, horizon, reference, discount)
        result[issuer] = {name: {metric: stats[metric] for metric in ("matchedPrecision", "matchedRecall")}
                          for name, stats in endpoints["methods"].items()}
    return result


def paired_winner_weight_difference(windows, horizon, reference, discount):
    cutoff = (1 + reference) ** horizon / (1 - discount)
    lower, upper, dates = 0.0, 0.0, 0
    for rows in windows:
        if not rows:
            continue
        dates += 1
        total = sum(row["weight"] for row in rows)
        for row in rows:
            uncapped, capped = (row["forecasts"][method] >= row["price"] * cutoff for method in BLENDS)
            change = (int(uncapped) - int(capped)) * row["weight"] / total
            if row["observed"] is None:
                lower += min(0, change)
                upper += max(0, change)
            elif row["observed"] > row["price"] * row["indexRatio"] / (1 - discount):
                lower += change
                upper += change
    return [lower / dates, upper / dates] if dates else None


def rehearsal_window(cohort, directory, horizon, reference, cap, candidates, audit=None):
    receipt = READ(RESEARCH / f"fair-value-broad-{cohort}-freeze.json")
    rehearsal = READ(RESEARCH / f"fair-value-broad-{cohort}-five-year-rehearsal.json")
    book = RANGES["verified"](directory / "forecast.json", receipt["objects"]["forecast.json"])
    replay = RANGES["verified"](directory / "score.json", rehearsal["objects"]["score.json"])
    assert replay["forecastSha256"] == rehearsal["originalForecastSha256"] == receipt["objects"]["forecast.json"]
    assert book["formation"] == replay["formation"] and replay["horizon"] == horizon
    market = directory / "market"
    manifest = RANGES["verified"](market / "source-manifest.json", rehearsal["marketInputManifestSha256"])
    if fund_receipt := replay.get("fundInputReceiptSha256"):
        manifest = RANGES["verified"](market / "fund-sources.json", fund_receipt)
    index_file = market / "sp500.csv"
    assert HASH(index_file.read_bytes()) == manifest["sources"]["sp500.csv"]["sha256"]
    index = RANGES["BROAD"]["V"]["market_closes"](index_file)
    ratio = index[replay["terminal"]] / index[replay["formation"]]
    if audit:
        audit_receipt = READ(RESEARCH / "fair-value-broad-june-2021-price-audit.json")
        extended = RANGES["verified"](audit, audit_receipt["objects"]["class-audited-score.json"])
        for key in ("formation", "terminal", "horizon"):
            assert extended[key] == replay[key]
        assert extended["originalScoreSha256"] == rehearsal["objects"]["score.json"]
        assert extended["originalForecastSha256"] == replay["forecastSha256"]
        replay = extended
    cases = {row["securityId"]: row for row in replay["cases"]}
    qualified = [row | {"ticker": cases[row["securityId"]]["ticker"] or row["securityId"]}
                 for row in book["rows"] if row["eligible"]]
    marks = {sid: {"observed": {str(horizon): row["observedPrice"]}} for sid, row in cases.items()}
    rows = RANGES["cohort_values"](qualified, marks, horizon, ratio, reference, cap, candidates)
    return RANGES["make_cohort"](replay["formation"], replay["terminal"], horizon, rows)


def rehearsal_cohorts(capped, march, january, june, june_audit, horizon, reference, cap):
    candidates = READ(RANGES["CAPS"]["REGISTER"])["candidates"]
    windows = [w for w in RANGES["modern_cohorts"](capped, march, reference, cap, candidates) if w["horizon"] == horizon]
    windows.append(rehearsal_window("january-2020", january, horizon, reference, cap, candidates))
    if june:
        windows.append(rehearsal_window("june-2021", june, horizon, reference, cap, candidates, june_audit))
    assert len(windows) == len({w["formation"] for w in windows}) == (8 if june else 7)
    return sorted(windows, key=lambda w: w["formation"])


def run(capped, march, january, june=None, june_audit=None):
    rules = READ(REGISTER)
    horizon, cuts, methods = (rules[k] for k in ("historicalHorizon", "capitalizationCutsUsd", "methods"))
    decision = READ(RANGES["REGISTRATION"])
    book = RANGES["verified"](RANGES["SNAPSHOT"], decision["snapshotSha256"])
    reference, discount = book["benchmarkRates"][0], book["discount"]
    windows = rehearsal_cohorts(capped, march, january, june, june_audit, horizon, reference, min(cuts))
    cohort = [w["paired"] + w["unresolved"] for w in windows]
    result = {}
    for cutoff in cuts:
        selected = [[row for row in rows if row["weight"] >= cutoff] for rows in cohort]
        result[str(cutoff)] = ENGINE["capital_weighted_calls"](selected, methods, horizon, reference, discount) | {
            "withoutEachIssuer": sensitivity(selected, horizon, reference, discount)}
        if june:
            result[str(cutoff)]["uncappedMinusCappedWinnerWeightBounds"] = paired_winner_weight_difference(
                selected, horizon, reference, discount)
        if june_audit:
            paired = [[row for row in rows if row["observed"] is not None] for rows in selected]
            paired = [rows for rows in paired if rows]
            result[str(cutoff)]["priceAccuracy"] = {
                "matchedObservations": sum(map(len, paired)),
                "equalFormationWeightedMaePp": {
                    name: mean(sum(row["weight"] * abs(row["forecasts"][name] - row["observed"]) / row["price"]
                                   for row in rows) / sum(row["weight"] for row in rows) * 100 for rows in paired)
                    for name in methods
                } if paired else {},
            }
    return {"role": rules["role"], "registrationSha256": HASH(REGISTER.read_bytes()), "horizon": horizon,
            "referenceRate": reference, "discount": discount, "formationDates": [w["formation"] for w in windows],
            "capitalizationCuts": result}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for label in ("capped", "march", "january"):
        parser.add_argument(label, type=Path)
    parser.add_argument("--additional-june", type=Path, help="include the separately archived June 2021 five-year replay")
    parser.add_argument("--june-audit", type=Path, help="use the separately archived original-share audit for June 2021")
    args = parser.parse_args()
    if args.june_audit and not args.additional_june:
        parser.error("--june-audit requires --additional-june")
    print(json.dumps(run(args.capped, args.march, args.january, args.additional_june, args.june_audit),
                     indent=2, sort_keys=True, allow_nan=False))
