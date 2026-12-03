"""Forecast operating earnings based on the profit earned on additional sales."""

import argparse
import json
import math
from pathlib import Path
import runpy

HERE = Path(__file__).resolve().parent
MARGIN_TRIAL = runpy.run_path(str(HERE / "valuation-research-margin-persistence.py"))
RESEARCH = MARGIN_TRIAL["RESEARCH"]
REGISTER = RESEARCH / "fair-value-incremental-margin-registration.json"
RECEIPT = RESEARCH / "fair-value-incremental-margin-receipt.json"
CANDIDATE = "incrementalMarginCapped"
CAPPED, GARP, FLAT = (MARGIN_TRIAL[key] for key in ("CAPPED", "GARP", "FLAT"))


def annual_evidence(facts, day, rules):
    periods = MARGIN_TRIAL["comparable_annual_periods"](facts, day)
    return evidence_from_periods(periods, rules)


def evidence_from_periods(periods, rules):
    if periods is None:
        return None
    history, dates = periods
    daily = []
    for row, (start, end) in zip(history, dates, strict=True):
        days = (end - start).days + 1
        daily.append({field: row[field] / days for field in ("sales", "op")})

    newest, middle, oldest = daily
    sales_increase = newest["sales"] - oldest["sales"]
    if (not newest["sales"] > middle["sales"] > oldest["sales"]
            or sales_increase < rules["minimumTwoYearSalesGrowth"] * oldest["sales"]):
        return None
    incremental_margin = (newest["op"] - oldest["op"]) / sales_increase
    return {"reportedIncrementalOperatingMargin": incremental_margin,
            "forecastIncrementalOperatingMargin": min(1.0, max(0.0, incremental_margin)),
            "annualAccessions": [row["accession"] for row in history]}


def projected_margin_change(evidence, sales_log_growth, current_margin):
    if sales_log_growth <= 0:
        return None
    incremental_margin = evidence["forecastIncrementalOperatingMargin"]
    operating_log_growth = math.log1p(math.expm1(sales_log_growth) * incremental_margin / current_margin)
    return operating_log_growth - sales_log_growth


def checked_forward(path, recovered, reg, freeze_receipt, horizon):
    receipt = json.loads(RECEIPT.read_text())
    methods = (CAPPED, CANDIDATE, FLAT, GARP, "upsideProtected", "fixed8", "fixed10")
    check = MARGIN_TRIAL["BASE"]["checked_recovered_alternatives"]
    rules, views, inputs = check(path, recovered, reg, freeze_receipt, horizon,
                                 registration=REGISTER, receipt=receipt, methods=methods)
    rows = views["recoveredHealth"]
    key = str(horizon)
    return rules, views, inputs | {
        "incrementalMarginRegistrationSha256": receipt["registrationSha256"],
        "incrementalMarginForecastSha256": receipt["objects"]["forecasts.json"],
        "eligibleCompanies": len(rows),
        "changedForecasts": sum(row["forecasts"][key][CANDIDATE] != row["forecasts"][key][CAPPED] for row in rows),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    freeze = modes.add_parser("freeze")
    for name in ("formations", "facts", "health"):
        freeze.add_argument(name, type=Path)
    score = modes.add_parser("score")
    score.add_argument("forecast", type=Path)
    score.add_argument("development", type=Path)
    args = parser.parse_args()
    if args.mode == "freeze":
        output = MARGIN_TRIAL["freeze"](args.formations, args.facts, args.health,
                                        registration=REGISTER, candidate=CANDIDATE, annual_evidence=annual_evidence,
                                        projected_margin_change=projected_margin_change)
    else:
        output = MARGIN_TRIAL["score"](args.forecast, args.development,
                                       registration=REGISTER, receipt_path=RECEIPT, candidate=CANDIDATE)
    print(json.dumps(output, indent=2, sort_keys=True, allow_nan=False))
