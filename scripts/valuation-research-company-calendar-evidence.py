"""Build per-period valuation effects from already qualified public prices."""

import argparse
import json
from pathlib import Path
import runpy

HERE = Path(__file__).resolve().parent
CALLS = runpy.run_path(str(HERE / "valuation-research-capital-weighted-calls.py"))
ENGINE = runpy.run_path(str(HERE / "valuation-research-operating-model-comparison.py"))
RANK = runpy.run_path(str(HERE / "valuation-research-shortlist-ranking.py"))
RANGES, READ, RESEARCH = (CALLS[key] for key in ("RANGES", "READ", "RESEARCH"))
CANDIDATE = "equalBlendCappedAt40Pct"
CONTROLS = ("upsideProtected", "fixed8", "fixed10")


def summarize(window, horizon, rate, discount, ranking):
    rows = window["paired"] + window["unresolved"]
    rank_methods = (CANDIDATE, *CONTROLS, "growthAtReasonablePrice")
    forecasts = ENGINE["losses"](window["paired"], rank_methods) if window["paired"] else {}
    observed = ENGINE["pool"]([forecasts], rank_methods) if forecasts else {}
    prices = {control: {"bounds": ENGINE["date_loss_bounds"](window, CANDIDATE, control)["maePp"]}
              for control in CONTROLS}
    for control in prices:
        if observed:
            prices[control]["observed"] = observed[CANDIDATE]["maePp"] - observed[control]["maePp"]
    normalized = [row | {"issuerId": row.get("issuerId", row["name"])} for row in rows]
    return {"fromAt": window["formation"], "throughAt": window["terminal"], "eligible": len(rows),
            "matched": len(window["paired"]), "priceDifference": prices,
            "shortlist": RANK["compare"]({window["formation"]: normalized}, rank_methods, horizon, rate, discount, ranking)}


def comparison_panels(capped, march, january, june, june_audit, older, crisis, legacy_forecast, legacy_outcome,
                      *, minimum_modern_capitalization=None):
    rules = READ(RESEARCH / "fair-value-market-cape-transfer-registration.json")
    historical = READ(RESEARCH / "fair-value-decision-ranges-registration.json")
    decision = READ(RESEARCH / "fair-value-undervaluation-registration.json")
    rate = decision["benchmarkRates"][0]
    cap = minimum_modern_capitalization or rules["minimumModernMarketCap"]
    combinations = READ(RANGES["CAPS"]["REGISTER"])["candidates"]
    modern_five = CALLS["rehearsal_cohorts"](capped, march, january, june, june_audit, 5, rate, cap)
    assert [window["formation"] for window in modern_five] == rules["modernFormationDates"]
    modern_three = [window for window in RANGES["modern_cohorts"](capped, march, rate, cap, combinations)
                    if window["horizon"] == 3]
    legacy_seven = list(RANGES["legacy_cohorts"](older, crisis, rate, historical["olderMinimumCapitalization"]))
    initial = RANGES["verified"](legacy_forecast, rules["legacyForecastSha256"])
    outcome = RANGES["verified"](legacy_outcome, rules["legacyScoreSha256"])
    assert initial["formation"] == outcome["formation"] == rules["legacyFormation"]
    assert initial["terminal"] == outcome["terminal"] and outcome["forecastSha256"] == rules["legacyForecastSha256"]
    marks = {row["securityId"]: row for row in outcome["cases"]}
    assert marks.keys() == {row["securityId"] for row in initial["included"]}
    values = []
    for row in initial["included"]:
        mark = marks[row["securityId"]]
        values.append(row | {"name": mark["ticker"], "forecasts": row["forecasts"]["5"],
                             "indexRatio": outcome["indexPriceRatio"], "observed": mark["observedPrice"],
                             "relativeActualToForecast": mark["observedPrice"]})
    legacy_five = RANGES["make_cohort"](initial["formation"], initial["terminal"], 5, values)
    return {"modernThreeYear": (3, modern_three), "modernFiveYear": (5, modern_five),
            "legacyFiveYearFundWeights": (5, [legacy_five]), "legacySevenYear": (7, legacy_seven)}


def score(capped, march, january, june, june_audit, older, crisis, legacy_forecast, legacy_outcome):
    rank = READ(RANK["REGISTER"])
    decision = READ(RESEARCH / "fair-value-undervaluation-registration.json")
    rate, discount = decision["benchmarkRates"][0], decision["minimumDiscount"]
    panels = comparison_panels(capped, march, january, june, june_audit, older, crisis, legacy_forecast, legacy_outcome)
    return {name: [summarize(window, horizon, rate, discount, rank) for window in sorted(windows, key=lambda w: w["formation"])]
            for name, (horizon, windows) in panels.items()}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("capped", "march", "january", "june", "june_audit", "older", "crisis", "legacy_forecast", "legacy_outcome"):
        parser.add_argument(name, type=Path)
    print(json.dumps(score(**vars(parser.parse_args())), indent=2, sort_keys=True, allow_nan=False))
