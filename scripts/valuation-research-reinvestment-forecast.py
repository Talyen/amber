"""Test fixed sales-growth persistence rules against frozen earnings forecasts."""

import argparse
from datetime import datetime
import json
import math
from pathlib import Path
import runpy
from statistics import fmean, median

HERE = Path(__file__).resolve().parent
DURABLE = runpy.run_path(str(HERE / "valuation-research-durable-earnings.py"))
STYLE = runpy.run_path(str(HERE / "valuation-research-broad-adaptive-style.py"))
READ, HASH, RESEARCH, ECON, checked = (DURABLE[k] for k in ("READ", "HASH", "RESEARCH", "ECON", "checked"))
REGISTER = RESEARCH / "fair-value-reinvestment-forecast-registration.json"
RECEIPT = RESEARCH / "fair-value-reinvestment-forecast-receipt.json"
BASE = "salesMarginAndShares"
CAPPED = "equalBlendCappedAt40Pct"


def rules():
    config = READ(REGISTER)
    for filename, digest in config["modelInputs"].items():
        assert HASH((RESEARCH / filename).read_bytes()) == digest, filename
    return config


def freeze(roots, facts_path, base_earnings, december_earnings):
    config = rules()
    raw_pins = READ(STYLE["REGISTRATION"])["sourceFiles"]
    forward_pins = READ(RESEARCH / "fair-value-forward-style-registration.json")["decemberSourceFiles"]
    assert all(raw_pins[key] == forward_pins[key] for key in raw_pins.keys() & forward_pins.keys())
    facts = STYLE["read_facts"](facts_path, raw_pins | forward_pins)
    baseline = checked(base_earnings, config["baselineEarningsSha256"])["cohorts"]
    baseline |= {"2021-12-31": checked(december_earnings, config["baselineDecemberEarningsSha256"])["cohorts"]["2021-12-31"]}
    recipe = READ(DURABLE["REGISTER"])
    extended = recipe | {"salesHalfLifeYears": recipe["productiveSalesHalfLifeYears"]}
    economics = READ(ECON["REGISTER"])
    hurdle = economics["costOfCapital"]
    result = {}

    for label, spec in config["cohorts"].items():
        original = checked(roots[label], spec["sourceForecastSha256"])
        day = spec["formation"]
        assert (day, spec["formationRegistrationSha256"]) == (original["formation"], original["registrationSha256"])
        anchors = baseline[day]
        assert anchors["sourceForecastSha256"] == spec["sourceForecastSha256"]
        bases = {row["securityId"]: basis for row in original["rows"]
                 if row.get("forecasts") and (basis := DURABLE["operating_basis"](row)) is not None}
        multiple = median(basis["multiple"] for basis in bases.values())
        growth = median(basis["opGrowth"] for basis in bases.values())
        rows = {}
        for row in original["rows"]:
            if not row["eligible"]:
                continue
            sid, cik = row["securityId"], row["issuerId"]
            annual = ECON["annual_history"](facts[cik], day, recipe["annualHistoryYears"], verified_debt=True)
            assert all(period["filed"] < day for period in annual)
            book = ECON["operating_economics"](annual, economics)
            source = anchors["rows"][sid]
            assert all(source[key] == row[key] for key in ("price", "weight", "issuerId"))
            recalculated = DURABLE["forecast_company"](row, annual, bases[sid], multiple, growth, recipe, economics)
            longer = DURABLE["forecast_company"](row, annual, bases[sid], multiple, growth, extended, economics)
            gates = (book is not None and (book["incrementalReturn"] or 0) > hurdle,
                     book is not None and min(book["returns"]) > hurdle, True)
            horizons = {}
            for h, point in source["horizons"].items():
                baseline_eps = point["operatingEps"][BASE]
                recalculated_eps = recalculated["horizons"][h]["operatingEps"][BASE]
                assert math.isclose(baseline_eps, recalculated_eps, rel_tol=1e-12), (day, sid, h)
                longer_eps = longer["horizons"][h]["operatingEps"][BASE]
                baseline_price = point["prices"][BASE]
                activated = {method: allowed and longer_eps > recalculated_eps
                             for method, allowed in zip(config["candidateMethods"], gates, strict=True)}
                forecasts = {method: longer_eps if triggered else baseline_eps for method, triggered in activated.items()}
                prices = {method: longer["horizons"][h]["prices"][BASE] if triggered else baseline_price
                          for method, triggered in activated.items()}
                horizons[h] = {"operatingEps": {BASE: baseline_eps} | forecasts, "activated": activated,
                               "prices": {BASE: baseline_price, CAPPED: row["forecasts"][h].get(CAPPED),
                                          "fixed10": row["forecasts"][h]["fixed10"]} | prices}
            rows[sid] = {k: row[k] for k in ("price", "weight", "issuerId")} | {
                "legacyProductive": source["productive"], "annualAccessions": [p["accession"] for p in annual],
                "incrementalReturn": None if book is None else book["incrementalReturn"],
                "returnsOnOpeningCapital": None if book is None else book["returns"], "horizons": horizons}
        assert rows.keys() == anchors["rows"].keys()
        result[day] = spec | {"rows": rows}
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "cohorts": result}


def verified_forecast(path):
    receipt = READ(RECEIPT)
    spec = rules()
    data = checked(path, receipt["objects"]["reinvestment-forecasts.json"])
    assert data["registrationSha256"] == receipt["registrationSha256"] == HASH(REGISTER.read_bytes())
    return spec, receipt, data


def evaluate(path, price_roots, style_forecasts, earnings_errors):
    config, _, forecast = verified_forecast(path)
    style_receipt = READ(STYLE["RECEIPT"])
    style = checked(style_forecasts, style_receipt["objects"]["style-forecasts.json"])
    assert style["registrationSha256"] == HASH(STYLE["REGISTRATION"].read_bytes())
    closes = STYLE["join_outcomes"](price_roots, style, READ(STYLE["REGISTRATION"]))
    evidence = checked(earnings_errors, READ(RESEARCH / "fair-value-broad-earnings-errors-receipt.json")["objects"]["earnings-score.json"])
    actual_eps = {window["formation"]: {row["issuerId"]: row["actualOperatingEps"] for row in window["rows"]}
                  for window in evidence["windows"]}
    calls = READ(RESEARCH / "fair-value-undervaluation-registration.json")
    rate, discount = calls["benchmarkRates"][0], calls["minimumDiscount"]
    horizon = evidence["horizon"]
    candidates = config["candidateMethods"]
    methods = ["fixed10", CAPPED, BASE, *candidates]
    resolved = {}
    for label, window in closes.items():
        day = style["cohorts"][label]["formation"]
        projected = forecast["cohorts"][day]["rows"]
        assert {row["issuerId"] for row in window} == {row["issuerId"] for row in projected.values()}
        by_issuer = {row["issuerId"]: row for row in projected.values()}
        rows = []
        for row in window:
            if row["weight"] < config["largeCompanyCutoff"]:
                continue
            expected = by_issuer[row["issuerId"]]["horizons"][str(horizon)]
            assert math.isclose(row["forecasts"][CAPPED], expected["prices"][CAPPED], rel_tol=1e-12)
            rows.append(row | {"forecasts": expected["prices"], "activated": expected["activated"],
                               "actualOperatingEps": actual_eps[day].get(row["issuerId"]), "eps": expected["operatingEps"]})
        resolved[day] = rows

    def summarize_eps(groups):
        errors = {}
        for day, rows in groups.items():
            matched = [r for r in rows if r["actualOperatingEps"]]
            if matched:
                denominator = sum(r["weight"] for r in matched)
                errors[day] = {name: 100 * sum(r["weight"] * abs(math.log(r["eps"][name] / r["actualOperatingEps"]))
                                              for r in matched) / (horizon * denominator) for name in [BASE, *candidates]}
        return {name: fmean(e[name] for e in errors.values()) for name in [BASE, *candidates]} if errors else {}

    primary = STYLE["report_methods"](resolved, methods, rate, discount, horizon)
    activated = {}
    for method in candidates:
        group = {day: [row for row in rows if row["activated"][method]] for day, rows in resolved.items()}
        activated[method] = {"activatedByDate": {day: len(rows) for day, rows in group.items()},
                             "distinctIssuers": len({row["issuerId"] for rows in group.values() for row in rows}),
                             "epsLogMaePp": summarize_eps(group),
                             "priceResults": STYLE["report_methods"](group, [CAPPED, BASE, method], rate, discount, horizon)}
    return {"scope": config["evaluation"], "horizon": horizon, "forecastSha256": HASH(path.read_bytes()),
            "fullRoster": primary, "fiveYearEpsLogMaePp": summarize_eps(resolved), "activated": activated}


def forward_forecasts(path, rows, registration, base):
    config, receipt, forecast = verified_forecast(path)
    day, horizon = registration["formation"], registration["scoreHorizon"]
    spec = forecast["cohorts"][day]
    declared, = [row for row in config["cohorts"].values() if row["formation"] == day]
    assert all(spec[key] == value for key, value in declared.items())
    assert (spec["terminal"], spec["terminalCloseUtc"], spec["horizon"], spec["sourceForecastSha256"],
            spec["formationRegistrationSha256"]) == (registration["terminal"], registration["terminalCloseUtc"], horizon,
                                                         base["objects"]["forecast.json"], base["registrationSha256"])
    assert datetime.fromisoformat(base["frozenAtUtc"]) <= datetime.fromisoformat(receipt["frozenAtUtc"]) < (
        datetime.fromisoformat(spec["terminalCloseUtc"]))
    healthy = [row for row in rows if row["eligible"]]
    assert spec["rows"].keys() == {row["securityId"] for row in healthy}
    h, choices = str(horizon), config["candidateMethods"]
    paired = []
    for source in healthy:
        stored = spec["rows"][source["securityId"]]
        assert all(source[key] == stored[key] for key in ("issuerId", "price", "weight"))
        values = stored["horizons"][h]["prices"]
        assert math.isclose(values["fixed10"], source["forecasts"][h]["fixed10"], rel_tol=1e-12)
        paired.append(source | {"forecasts": {h: {name: values[name] for name in (BASE, *choices)}}})
    return receipt["objects"]["reinvestment-forecasts.json"], paired, (BASE, *choices)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    stage = parser.add_subparsers(dest="mode", required=True)
    before = stage.add_parser("freeze")
    for name in ("january", "march", "june", "december", "facts", "base_earnings", "december_earnings"):
        before.add_argument(name, type=Path)
    after = stage.add_parser("score")
    for name in ("forecast", "style_roots", "style_forecasts", "earnings_errors"):
        after.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.mode == "freeze":
        roots = {label: getattr(args, label.split("-")[0]) for label in rules()["cohorts"]}
        out = freeze(roots, args.facts, args.base_earnings, args.december_earnings)
    else:
        out = evaluate(args.forecast, args.style_roots, args.style_forecasts, args.earnings_errors)
    print(json.dumps(out, indent=2, sort_keys=True, allow_nan=False))
