"""Compare average and company-specific forecast errors on the same price outcomes."""

import argparse
from datetime import datetime
import json
from pathlib import Path
import runpy

HERE = Path(__file__).resolve().parent
ATTRIBUTION = runpy.run_path(str(HERE / "valuation-research-company-error-attribution.py"))
MARGIN = runpy.run_path(str(HERE / "valuation-research-incremental-margin.py"))
GROWTH = MARGIN["MARGIN_TRIAL"]["BASE"]
READ, HASH, RESEARCH, pinned = (GROWTH[key] for key in ("READ", "HASH", "RESEARCH", "pinned"))
REGISTER = RESEARCH / "fair-value-challenger-error-attribution-registration.json"


def registered_inputs():
    rules = READ(REGISTER)
    return rules, {name: pinned(RESEARCH / name, digest) for name, digest in rules["inputs"].items()}


def paired_challengers(scenarios, margins):
    by_security = {row["securityId"]: row for row in margins}
    assert len(by_security) == len(margins) == len(scenarios)
    assert by_security.keys() == {row["securityId"] for row in scenarios}
    paired = []
    for row in scenarios:
        other = by_security[row["securityId"]]
        assert all(row[key] == other[key] for key in ("issuerId", "price", "weight", "observed", "indexRatio"))
        growth, margin = row["forecasts"], other["forecasts"]
        assert all(growth[method] == margin[method] for method in growth.keys() & margin.keys())
        paired.append(row | {"forecasts": growth | margin})
    return paired


def forward_preflight(reg):
    rules, _ = registered_inputs()
    assert datetime.fromisoformat(rules["registeredAtUtc"]) < datetime.fromisoformat(reg["terminalCloseUtc"])
    return ATTRIBUTION["forward_preflight"](reg) | {"challengerRegistrationSha256": HASH(REGISTER.read_bytes())}


def forward(scenarios, margins, prices, ratio, reg, horizon):
    _, scenario_views, scenario_proof = scenarios
    _, margin_views, margin_proof = margins
    assert all(scenario_proof[key] == margin_proof[key] for key in ("forecastSha256", "capitalizationCutUsd"))
    prepare = ATTRIBUTION["prepared_outcomes"]
    growth = prepare(scenario_views["recoveredHealth"], prices, ratio, horizon)
    margin = prepare(margin_views["recoveredHealth"], prices, ratio, horizon)
    window = ATTRIBUTION["matched_window"](reg["formation"], reg["terminal"], paired_challengers(growth, margin))
    methods = tuple(dict.fromkeys((*scenarios[0]["methods"], *margins[0]["methods"])))
    return forward_preflight(reg) | {"capitalizationCutUsd": scenario_proof["capitalizationCutUsd"],
                                     "scope": "Both frozen challengers on the wider health roster", **ATTRIBUTION["panel"]([window], methods)}


def development(growth_path, margin_path, outcomes):
    _, inputs = registered_inputs()
    sample = inputs["fair-value-operating-acceleration-registration.json"]
    growth_receipt = inputs["fair-value-growth-scenarios-receipt.json"]
    margin_receipt = inputs["fair-value-incremental-margin-receipt.json"]
    growth = pinned(growth_path, growth_receipt["objects"]["forecasts.json"])
    margin = pinned(margin_path, margin_receipt["objects"]["forecasts.json"])
    assert growth["registrationSha256"] == growth_receipt["registrationSha256"]
    assert margin["registrationSha256"] == margin_receipt["registrationSha256"]
    assert growth["healthForecastSha256"] == margin["healthForecastSha256"]
    prepare = GROWTH["TRIAL"]["development_windows"]
    scenarios, margins = (prepare(book, sample, outcomes) for book in (growth, margin))
    assert scenarios.keys() == margins.keys()
    methods = (*GROWTH["METHODS"], MARGIN["CANDIDATE"], MARGIN["FLAT"])
    by_formation = {item["formation"]: (name, item["development"]["files"]["outcome.json"])
                    for name, item in sample["cohorts"].items() if "development" in item}
    panels = {}
    for horizon, groups in scenarios.items():
        assert groups.keys() == margins[horizon].keys()
        windows = []
        for day, rows in groups.items():
            name, digest = by_formation[day]
            terminal = pinned(outcomes / name / "outcome.json", digest)["terminal"]
            pair = paired_challengers(rows, margins[horizon][day])
            windows.append(ATTRIBUTION["matched_window"](day, terminal, pair))
        panels[str(horizon)] = ATTRIBUTION["panel"](windows, methods)
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "scope": "Previously exposed development outcomes", "horizons": panels}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("growth_forecasts", "margin_forecasts", "development_outcomes"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    print(json.dumps(development(args.growth_forecasts, args.margin_forecasts, args.development_outcomes),
                     indent=2, sort_keys=True, allow_nan=False))
