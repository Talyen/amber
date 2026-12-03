"""Replay sales scenarios with their original incremental operating margin."""

import argparse
import json
import math
from pathlib import Path
import runpy
from statistics import fmean, median

HERE = Path(__file__).resolve().parent
BASE = runpy.run_path(str(HERE / "valuation-research-growth-scenarios.py"))
READ, HASH, RESEARCH, pinned, ENTERPRISE, DURABLE, STYLE, RANKING = (
    BASE[key] for key in ("READ", "HASH", "RESEARCH", "pinned", "ENTERPRISE", "DURABLE", "STYLE", "RANKING")
)
REGISTER = RESEARCH / "fair-value-operating-leverage-registration.json"
RECEIPT = RESEARCH / "fair-value-operating-leverage-receipt.json"
CAPPED, GARP, GROWTH = (BASE[key] for key in ("CAPPED", "GARP", "CANDIDATE"))
MARGIN = "incrementalMarginCapped"


def plan():
    rules = READ(REGISTER)
    return rules, {name: pinned(RESEARCH / name, digest) for name, digest in rules["inputs"].items()}


def read_forecasts(path, receipt):
    source = pinned(path, receipt["objects"]["forecasts.json"])
    assert source["registrationSha256"] == receipt["registrationSha256"]
    return source


def sales_effects(sales, spread, leverage):
    def relative_profit(effective_sales_growth):
        return 1 + leverage * math.expm1(effective_sales_growth)

    center = relative_profit(sales)
    assert center > 0

    def log_response(delta):
        profit = relative_profit(sales + delta)
        return math.log(profit / center) if profit > 0 else -math.inf

    return [log_response(-spread), log_response(spread)]


def scenario_price(row, point, effects, center, original, duration, limit, cap):
    multiplier = fmean(math.exp((DURABLE["limit"](center + offset, limit) - original) * duration) for offset in effects)
    return ENTERPRISE["capped"](row, point, point[GARP] * multiplier, cap)


def freeze(formations, growth_path, margin_path):
    rules, inputs = plan()
    sample = inputs["fair-value-operating-acceleration-registration.json"]
    audit = inputs["fair-value-formation-coverage-audit.json"]
    original_health = inputs["fair-value-recover-balance-receipt.json"]["objects"]["forecasts.json"]
    growth, margins = (read_forecasts(path, inputs[f"fair-value-{method}-receipt.json"]) for path, method in
                       ((growth_path, "growth-scenarios"), (margin_path, "incremental-margin")))
    assert growth["healthForecastSha256"] == margins["healthForecastSha256"] == original_health
    economics = inputs["fair-value-business-economics-registration.json"]
    limit = economics["maxRelativeOperatingLogGrowth"]
    cap = inputs["fair-value-capped-transfer-registration.json"]["candidates"][CAPPED]
    cohorts = {}
    for name, spec in sample["cohorts"].items():
        _, originals, reference = BASE["formation_earnings"](formations, name, spec, audit)
        peer_growth = median(basis["opGrowth"] for basis in reference.values())
        growing, profit = growth["cohorts"][name], margins["cohorts"][name]
        day, source = spec["formation"], spec["files"]["forecast.json"]
        assert all((cohort["formation"], cohort["sourceForecastSha256"]) == (day, source) for cohort in (growing, profit))
        assert growing["rows"].keys() == profit["rows"].keys()
        rows = {}
        for sid, row in profit["rows"].items():
            growth_row = growing["rows"][sid]
            assert all(row[key] == growth_row[key] == originals[sid][key] for key in ("issuerId", "price", "weight"))
            spread = growth_row["appliedSpreads"][GROWTH]
            adjustment = row["relativeGrowthAdjustments"].get(MARGIN)
            eligible = spread > 0 and adjustment is not None
            original = DURABLE["limit"](reference[sid]["opGrowth"] - peer_growth, limit)
            forecasts = {}
            if eligible:
                current, prior = (originals[sid]["facts"][period] for period in ("current", "prior"))
                sales = math.log((current["revenue"] / current["days"]) / (prior["revenue"] / prior["days"]))
                operating_margin = current["operatingIncome"] / current["revenue"]
                incremental_margin = row["marginTrendEvidence"]["forecastIncrementalOperatingMargin"]
                shocks = {rules["candidate"]: sales_effects(sales, spread, incremental_margin / operating_margin),
                          rules["control"]: [-spread, spread]}
            for horizon, point in row["forecasts"].items():
                alternative = growth_row["forecasts"][horizon]
                assert all(point[key] == alternative[key] for key in (CAPPED, GARP, "upsideProtected", "fixed8", "fixed10"))
                methods = dict.fromkeys((rules["candidate"], rules["control"]), point[MARGIN])
                if eligible:
                    duration = DURABLE["decay_sum"](economics["operatingGrowthHalfLifeYears"], int(horizon))
                    center = original + adjustment
                    assert math.isclose(point[MARGIN], scenario_price(row, point, [0.0], center, original, duration, limit, cap), rel_tol=1e-12)
                    methods = {method: scenario_price(row, point, effects, center, original, duration, limit, cap)
                               for method, effects in shocks.items()}
                forecasts[horizon] = {key: point[key] for key in (CAPPED, MARGIN, "upsideProtected", "fixed8", "fixed10")} | {
                    GROWTH: alternative[GROWTH], **methods}
            rows[sid] = {key: row[key] for key in ("issuerId", "securityId", "price", "weight")} | {
                "forecasts": forecasts, "operatingLeverageSupported": eligible}
        cohorts[name] = {"formation": day, "sourceForecastSha256": source, "rows": rows}
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "cohorts": cohorts}


def score(forecast, development):
    rules, inputs = plan()
    sample = inputs["fair-value-operating-acceleration-registration.json"]
    calls = pinned(RESEARCH / "fair-value-undervaluation-registration.json", sample["decisionRulesSha256"])
    rank = pinned(RESEARCH / "fair-value-shortlist-ranking-registration.json", sample["shortlistRulesSha256"])
    rate, discount = calls["benchmarkRates"][0], calls["minimumDiscount"]
    receipt = READ(RECEIPT)
    frozen = read_forecasts(forecast, receipt)
    assert receipt["registrationSha256"] == HASH(REGISTER.read_bytes())
    dates = BASE["TRIAL"]["development_windows"](frozen, sample, development)
    methods, candidate = rules["methods"], rules["candidate"]
    results = {}
    for horizon, windows in dates.items():
        price = STYLE["report_methods"](windows, methods, rate, discount, horizon)
        shortlist = RANKING["compare"](windows, methods, horizon, rate, discount, rank)
        coverage = {day: sum(row["operatingLeverageSupported"] for row in rows) for day, rows in windows.items()}
        by_date = {day: STYLE["report_methods"]({day: rows}, methods, rate, discount, horizon)["error"]
                   for day, rows in windows.items()}
        results[horizon] = {"priceAndCalls": price, "shortlist": shortlist, "supportedByFormation": coverage, "priceByFormation": by_date}
    five = results[5]["priceAndCalls"]
    errors, reduced = five["error"], five["withoutLargestEachDate"]
    checks = {"lowerMaeThanBlendAndComponents": all(errors[candidate]["maePp"] < errors[m]["maePp"] for m in (CAPPED, GROWTH, MARGIN)),
              "lowerRmseThanBlend": errors[candidate]["rmsePp"] < errors[CAPPED]["rmsePp"],
              "lowerMaeWithoutLargest": reduced[candidate]["maePp"] < reduced[CAPPED]["maePp"],
              "lowerMaeWithMissingPrices": five["maeDifferenceVsCappedBounds"][candidate][1] < 0,
              "noFewerBoundedShortlistHits": results[5]["shortlist"]["methods"][candidate]["extraHitBounds"][0] >= 0}
    return {"forecastSha256": receipt["objects"]["forecasts.json"], "development": results,
            "advance": all(checks.values()), "advanceChecks": checks}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="mode", required=True)
    preparation = sub.add_parser("freeze")
    for name in ("formations", "growth", "margin"):
        preparation.add_argument(name, type=Path)
    scoring = sub.add_parser("score")
    for name in ("forecast", "development"):
        scoring.add_argument(name, type=Path)
    args = parser.parse_args()
    result = freeze(args.formations, args.growth, args.margin) if args.mode == "freeze" else score(args.forecast, args.development)
    print(json.dumps(result, indent=2, sort_keys=True, allow_nan=False))
