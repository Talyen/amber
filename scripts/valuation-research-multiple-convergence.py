"""Measure sensitivity to valuation multiple convergence at unchanged earnings."""

import argparse
from copy import deepcopy
import json
import math
from pathlib import Path
import runpy

COMPARE = runpy.run_path(str(Path(__file__).with_name("valuation-research-operating-model-comparison.py")))
READ, HASH, RESEARCH, RANGES = (COMPARE[key] for key in ("READ", "HASH", "RESEARCH", "RANGES"))
CAPS = RANGES["CAPS"]
ECONOMICS = RANGES["BROAD"]["ECONOMICS"]
REGISTER = RESEARCH / "fair-value-multiple-convergence-registration.json"
GROWTH, EARNINGS, HALF = "growthAtReasonablePrice", "earningsGrowth", "halfMultipleConvergence"


def operating_forecasts(book):
    rows = [row for row in book["rows"] if "forecasts" in row and "facts" in row]
    sources = {row["issuerId"]: row for row in rows}
    assert len(rows) == len(sources)
    cash = {issuer: {h: {"normalizedOwnerCash": None} for h in row["forecasts"]} for issuer, row in sources.items()}
    rules = READ(ECONOMICS["REGISTER"])
    estimates = ECONOMICS["forecast_formation"](book["formation"], deepcopy(rows), sources, cash, {}, rules)
    return {row["securityId"]: row for row in estimates["rows"]}


def estimates(original, forecast, row, horizon):
    assert forecast["securityId"] == row["securityId"] and forecast["price"] == row["price"]
    point, unadjusted = (forecast["forecasts"][horizon][method] for method in (GROWTH, EARNINGS))
    assert math.isclose(point, original[GROWTH], rel_tol=1e-12)
    assert unadjusted is not None and unadjusted > 0
    return original | {EARNINGS: unadjusted, HALF: math.sqrt(point * unadjusted)}


def holdout(book_file, name, candidates, methods):
    receipt = READ(RESEARCH / f"fair-value-broad-{name}-freeze.json")
    source = receipt["objects"]["forecast.json"]
    book = RANGES["verified"](book_file, source)
    registration = RANGES["verified"](RESEARCH / f"fair-value-broad-{name}-registration.json", receipt["registrationSha256"])
    assert (book["formation"], book["terminal"]) == (registration["formation"], registration["terminal"])
    operating = operating_forecasts(book)
    horizon = registration["scoreHorizon"]
    key = str(horizon)
    rows = {}
    for row in book["rows"]:
        if row["eligible"]:
            sid = row["securityId"]
            baseline = CAPS["prepared"](row, horizon, candidates)["forecasts"][key]
            forecasts = estimates(baseline, operating[sid], row, key)
            rows[sid] = {field: row[field] for field in ("issuerId", "price", "weight")} | {
                "forecasts": {method: forecasts[method] for method in methods}}
    return {"formation": book["formation"], "terminal": book["terminal"], "horizon": horizon,
            "sourceForecastSha256": source, "rows": rows}


def run(capped, march, summary_only):
    rules = READ(REGISTER)
    range_rules = READ(RANGES["REGISTRATION"])
    decision = RANGES["verified"](RANGES["SNAPSHOT"], range_rules["snapshotSha256"])
    reference, discount = decision["benchmarkRates"][0], decision["discount"]
    cfg = READ(CAPS["REGISTER"])
    candidates = cfg["candidates"]
    source_book = RANGES["verified"](capped / "independent-formation-forecasts.json", cfg["inputs"]["independent-formation-forecasts.json"])
    original = {day: {r["securityId"]: r for r in rows} for day, rows in source_book["cohorts"].items()}
    march_freeze = READ(RESEARCH / "fair-value-broad-march-2020-freeze.json")
    march_book = RANGES["verified"](march / "forecast.json", march_freeze["objects"]["forecast.json"])
    original[march_book["formation"]] = operating_forecasts(march_book)
    windows = [w for w in RANGES["modern_cohorts"](capped, march, reference, range_rules["modernMinimumCapitalization"], candidates)
               if w["horizon"] == 5]
    for window in windows:
        for row in window["paired"] + window["unresolved"]:
            row["forecasts"] = estimates(row["forecasts"], original[window["formation"]][row["securityId"]], row, "5")
    historical = COMPARE["compare"](windows, 5, rules["methods"], reference, discount)
    del historical["windows"]
    cut = (1 + reference) ** 5 / (1 - discount)
    call_changes = {}
    for window in windows:
        winners = [row for row in window["paired"] if row["observed"] > row["price"] * row["indexRatio"] / (1 - discount)]
        added, lost = [], []
        for row in winners:
            forecasts = row["forecasts"]
            prior = forecasts[RANGES["MODEL"]] >= row["price"] * cut
            new = forecasts[HALF] >= row["price"] * cut
            if new and not prior:
                added.append(row["name"])
            if prior and not new:
                lost.append(row["name"])
        if added or lost:
            call_changes[window["formation"]] = {"addedWinners": added, "lostWinners": lost}
    historical["winnerCallChangesVersusCappedBlend"] = call_changes
    holdouts = [holdout(book, name, candidates, rules["methods"]) for book, name in (
        (capped / "broad/december-forecast.json", "december-2021"), (march / "forecast.json", "march-2020"))]
    if summary_only:
        for trial in holdouts:
            rows = trial.pop("rows")
            trial["healthyCompanies"] = len(rows)
            trial["calls"] = {method: sum(r["forecasts"][method] >= r["price"] * (1 + reference) ** trial["horizon"] / (1 - discount)
                                          for r in rows.values()) for method in rules["methods"]}
    return {"role": rules["role"], "registrationSha256": HASH(REGISTER.read_bytes()),
            "historical": historical, "frozenForecasts": {trial["formation"]: trial for trial in holdouts}}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("capped", type=Path)
    parser.add_argument("march", type=Path)
    parser.add_argument("--summary", action="store_true")
    args = parser.parse_args()
    print(json.dumps(run(args.capped, args.march, args.summary), indent=2, sort_keys=True, allow_nan=False))
