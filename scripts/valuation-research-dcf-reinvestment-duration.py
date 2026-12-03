"""Stress the length of profitable reinvestment using frozen trailing DCF inputs."""

import argparse
import json
import math
from pathlib import Path
import runpy

BASE = runpy.run_path(str(Path(__file__).with_name("valuation-research-dcf-earnings-base.py")))
REGISTER = BASE["RESEARCH"] / "fair-value-dcf-reinvestment-duration-registration.json"
READ, HASH = BASE["READ"], BASE["HASH"]
CONTROL = BASE["RECENT_DCF"]


def label(years):
    return f"trailingDcf{years}YearFade"


def extend(row, rules, years):
    evidence = row["evidence"]
    forecasts = {}
    for horizon, existing in row["forecasts"].items():
        prices = {label(n): None for n in years}
        if evidence is not None:
            basis = {"startingNopat": evidence["trailingNopat"], "netDebt": evidence["verifiedNetDebt"],
                     "reinvestmentRate": evidence["reinvestmentRate"],
                     "marginalReturnAssumed": evidence["marginalReturnAssumed"]}
            shares = evidence["currentDilutedShares"]
            project = BASE["ECONOMICS"]["projected_equity"]
            assert math.isclose(project(basis, shares, int(horizon), rules["baseFadeYears"], rules),
                                existing[CONTROL], rel_tol=1e-12)
            prices = {label(n): project(basis, shares, int(horizon), n, rules) for n in years}
        forecasts[horizon] = existing | prices
    return {**row, "forecasts": forecasts}


def freeze(forecast_file, current_file, registration):
    assert HASH(forecast_file.read_bytes()) == registration["trailingDcfForecastSha256"]
    assert HASH(current_file.read_bytes()) == registration["trailingDcfCurrentSha256"]
    rules_file = BASE["ECONOMICS"]["REGISTER"]
    assert HASH(rules_file.read_bytes()) == registration["valuationRulesSha256"]
    forecast = READ(forecast_file)
    current = READ(current_file)
    rules = READ(rules_file)
    years = registration["fadeYears"]
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "formation": current["formation"],
            "cohorts": {day: [extend(row, rules, years) for row in rows] for day, rows in forecast["cohorts"].items()},
            "current": [extend(row, rules, years) for row in current["rows"]]}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    sub = cli.add_subparsers(dest="command", required=True)
    preparation = sub.add_parser("freeze")
    preparation.add_argument("forecast", type=Path)
    preparation.add_argument("current", type=Path)
    scoring = sub.add_parser("score")
    scoring.add_argument("forecast", type=Path)
    scoring.add_argument("sha")
    scoring.add_argument("directory", type=Path)
    scoring.add_argument("index", type=Path)
    args = cli.parse_args()
    registration = READ(REGISTER)
    if args.command == "freeze":
        result = freeze(args.forecast, args.current, registration)
    else:
        assert HASH(args.forecast.read_bytes()) == args.sha
        forecast = READ(args.forecast)
        assert forecast["registrationSha256"] == HASH(REGISTER.read_bytes())
        result = {"role": registration["role"], "registrationSha256": forecast["registrationSha256"],
                  "forecastSha256": args.sha, **BASE["score_windows"](forecast["cohorts"], args.directory, args.index,
                                                                    CONTROL, tuple(map(label, registration["fadeYears"])))}
    print(json.dumps(result, indent=2))
