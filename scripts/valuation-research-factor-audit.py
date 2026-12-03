"""Measure dependence on each input without refitting the frozen price model."""

import argparse
from collections import Counter
import json
import math
from pathlib import Path
import runpy

EXPECTED = runpy.run_path(str(Path(__file__).with_name("valuation-research-expected-price.py")))
OP, PRIOR, READ, HASH = (EXPECTED[key] for key in ("OP", "PRIOR", "READ", "HASH"))
RESEARCH = EXPECTED["RESEARCH"]
REGISTRATION = RESEARCH / "fair-value-factor-audit-registration.json"
FEATURES = ("revenueGrowth", "marginChange", "startingMultiple", "shareChange")
METHODS = ("upsideProtected", "fixed8", "fixed10") + tuple("without-" + name for name in FEATURES)


def neutralized_book(forecast, rules, assumptions, priced_settings):
    result = {}
    price_terms = OP["PRICED"]["Terms"](*(priced_settings[key] for key in OP["PRICED"]["Terms"]._fields))
    for day, entries in forecast.items():
        methods = {}
        for feature in (None, *FEATURES):
            adjusted = []
            for row in entries:
                features = list(row["features"])
                if feature is not None:
                    features[FEATURES.index(feature)] = 0.0
                sales, margins, premium, _ = features
                priced_inputs = {"relativeRevenueGrowth": sales, "relativeMarginGrowth": margins,
                                 "logMultiplePremium": premium}
                variants = {}
                for year in rules["horizons"]:
                    multiple = OP["PRICED"]["factor"](priced_inputs, year, price_terms, priced_settings["approach"])
                    variants[str(year)] = row["price"] * (1 + priced_settings["assumedAnnualGrowth"]) ** year * multiple
                adjusted.append({**row, "features": features,
                                 "variants": {"pricedGrowth": variants,
                                              "revenueAndMargins": {h: p["revenueAndMargins"] for h, p in row["forecasts"].items()}}})
            methods[feature] = OP["forecast_book"]({day: adjusted}, assumptions, rules)[day]
        for i, row in enumerate(entries):
            for years, prices in row["forecasts"].items():
                for feature, alternate in methods.items():
                    assert row["ticker"] == alternate[i]["ticker"]
                    value = alternate[i]["forecasts"][years]["upsideProtected"]
                    if feature is None:
                        assert math.isclose(value, prices["upsideProtected"], rel_tol=1e-12), (day, row["ticker"], years)
                    else:
                        prices["without-" + feature] = value
        result[day] = entries
    return result


def main(directory):
    registered = READ(REGISTRATION)
    for name, digest in registered["inputs"].items():
        assert HASH((RESEARCH / name).read_bytes()) == digest, name
    _, windows, rules, forecast, _, _ = EXPECTED["validation_inputs"](directory)
    assumptions = READ(RESEARCH / "fair-value-operating-per-share-score.json")["assumptions"]
    priced = READ(RESEARCH / "fair-value-priced-growth-score.json")["models"]["growthHurdle"]
    variants = neutralized_book(forecast, rules, assumptions, priced)
    reports = EXPECTED["window_metrics"](variants, windows, METHODS)
    historical_score = READ(RESEARCH / "fair-value-expected-price-score.json")
    for report, old in zip(reports, historical_score["windows"], strict=True):
        assert (report["formation"], report["horizon"]) == (old["formation"], old["horizon"])
        assert report["metrics"]["upsideProtected"] == old["metrics"]["upsideProtected"]
    def summarize(group):
        summaries = {metric: EXPECTED["aggregate"](group, metric, METHODS)
                     for metric in ("metrics", "withoutLargest", "withoutNvidia")}
        changed = Counter()
        for window in group:
            for row in window["rows"]:
                for name in METHODS[3:]:
                    if not math.isclose(row["estimates"][name], row["estimates"]["upsideProtected"], rel_tol=1e-12):
                        changed[name] += 1
        return {**summaries, "matchedForecastsChanged": {name: changed[name] for name in METHODS[3:]}}
    return {"role": registered["role"], "registrationSha256": HASH(REGISTRATION.read_bytes()),
            "byHorizon": {str(horizon): summarize([r for r in reports if r["horizon"] == horizon])
                          for horizon in rules["horizons"]},
            "windows": [{k: v for k, v in window.items() if k != "rows"} for window in reports]}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("restored", type=Path)
    print(json.dumps(main(cli.parse_args().restored), indent=2))
