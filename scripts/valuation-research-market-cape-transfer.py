"""Test the registered CAPE adjustment on the broad and legacy company forecasts."""

import argparse
from datetime import datetime
import json
from pathlib import Path
import runpy
from statistics import fmean

HERE = Path(__file__).resolve().parent
MARKET = runpy.run_path(str(HERE / "valuation-research-market-cape.py"))
ENGINE = runpy.run_path(str(HERE / "valuation-research-operating-model-comparison.py"))
READ, HASH, RESEARCH = (MARKET[k] for k in ("READ", "HASH", "RESEARCH"))
REGISTER = RESEARCH / "fair-value-market-cape-transfer-registration.json"
FREEZE = RESEARCH / "fair-value-market-cape-transfer-freeze.json"
CALL_RULE = RESEARCH / "fair-value-undervaluation-registration.json"


def study_rules():
    rules = READ(REGISTER)
    assert rules["marketRuleSha256"] == HASH(MARKET["REGISTER"].read_bytes())
    assert rules["callRuleSha256"] == HASH(CALL_RULE.read_bytes())
    return rules


def freeze(workbook, frozen_at):
    rules = study_rules()
    assert HASH(workbook.read_bytes()) == rules["workbookSha256"]
    assert all(datetime.fromisoformat(frozen_at) < datetime.fromisoformat(spec["terminalCloseUtc"])
               for spec in rules["forwardEvaluations"].values())
    contract = MARKET["registration"]()
    capes = MARKET["capes"](workbook, contract)
    dates = set(rules["modernFormationDates"]) | {rules["legacyFormation"]} | rules["forwardEvaluations"].keys()
    return {"frozenAtUtc": frozen_at, "registrationSha256": HASH(REGISTER.read_bytes()),
            "workbookSha256": rules["workbookSha256"], "forwardStyleForecastSha256": rules["forwardStyleForecastSha256"],
            "marketByDate": {day: MARKET["market_basis"](day, capes, contract) for day in sorted(dates)}}


def frozen_market():
    rules = study_rules()
    frozen = READ(FREEZE)
    assert frozen["registrationSha256"] == HASH(REGISTER.read_bytes())
    assert frozen["workbookSha256"] == rules["workbookSha256"]
    assert frozen["forwardStyleForecastSha256"] == rules["forwardStyleForecastSha256"]
    return rules, frozen


def estimate_pair(row, pairs, factor):
    original = row["forecasts"]
    return row | {"forecasts": {name: original[name] for name in pairs} |
                             {companion: original[name] * factor for name, companion in pairs.items()}}


def measure(windows, basis, pairs, horizon, rate, discount):
    methods = [*pairs, *pairs.values()]
    comparisons, known, leave_largest = {}, [], []
    bounded = {candidate: [] for candidate in pairs.values()}
    call_rows = []
    for day, rows in sorted(windows.items()):
        if not rows:
            continue
        market = basis[day]
        factor = market["multipliers"][str(horizon)]
        assert factor > 0
        values = [estimate_pair(row, pairs, factor) for row in rows]
        paired = [row for row in values if row["observed"] is not None]
        unresolved = [row for row in values if row["observed"] is None]
        assert len(paired) + len(unresolved) == len(rows)
        call_rows.append(values)
        coverage = {"eligible": len(rows), "matched": len(paired), "market": market}
        if paired:
            largest = max(paired, key=lambda row: row["weight"])
            stats = ENGINE["losses"](paired, methods)
            known.append(stats)
            coverage["priceErrors"] = ENGINE["pool"]([stats], methods)
            if len(paired) > 1:
                leave_largest.append(ENGINE["losses"]([row for row in paired if row is not largest], methods))
        for method, candidate in pairs.items():
            differences = ENGINE["date_loss_bounds"]({"paired": paired, "unresolved": unresolved}, candidate, method)["maePp"]
            bounded[candidate].append(differences)
        comparisons[day] = coverage
    return {"priceErrors": ENGINE["pool"](known, methods) if known else {},
            "priceErrorsWithoutLargestEachDate": ENGINE["pool"](leave_largest, methods) if leave_largest else {},
            "absoluteErrorDifferenceFromOriginalBoundsPp": {
                name: [fmean(pair[i] for pair in values) for i in (0, 1)] if values else None for name, values in bounded.items()},
            "callsAtOriginalPriceHurdle": ENGINE["capital_weighted_calls"](call_rows, methods, horizon, rate, discount),
            "formations": comparisons}


def rate_parameters():
    reg = READ(CALL_RULE)
    return reg["benchmarkRates"][0], reg["minimumDiscount"]


def score(capped, march, january, june, june_audit, legacy_forecast, legacy_score):
    rules, fixed = frozen_market()
    archive = runpy.run_path(str(HERE / "valuation-research-capital-weighted-calls.py"))
    rate, discount = rate_parameters()
    horizon, cap = rules["historicalHorizon"], rules["minimumModernMarketCap"]
    recent = archive["rehearsal_cohorts"](capped, march, january, june, june_audit, horizon, rate, cap)
    assert [window["formation"] for window in recent] == rules["modernFormationDates"]
    modern = {window["formation"]: window["paired"] + window["unresolved"] for window in recent}
    verify = ENGINE["RANGES"]["verified"]
    old = verify(legacy_forecast, rules["legacyForecastSha256"])
    outcome = verify(legacy_score, rules["legacyScoreSha256"])
    assert old["formation"] == outcome["formation"] == rules["legacyFormation"]
    assert old["terminal"] == outcome["terminal"] and outcome["forecastSha256"] == rules["legacyForecastSha256"]
    marks = {row["securityId"]: row for row in outcome["cases"]}
    assert marks.keys() == {row["securityId"] for row in old["included"]}
    legacy = {old["formation"]: [row | {"name": marks[row["securityId"]]["ticker"], "forecasts": row["forecasts"][str(horizon)],
                                       "indexRatio": outcome["indexPriceRatio"], "observed": marks[row["securityId"]]["observedPrice"]}
                                 for row in old["included"]]}
    basis, pairs = fixed["marketByDate"], rules["pairedMethods"]
    return {"scope": rules["scope"], "freezeSha256": HASH(FREEZE.read_bytes()), "horizon": horizon,
            "modernLargeCompanies": measure(modern, basis, pairs, horizon, rate, discount),
            "legacyProfitablyGrowingCompanies": measure(legacy, basis, pairs, horizon, rate, discount)}


def forward_market(registration, style_receipt):
    rules, fixed = frozen_market()
    day = registration["formation"]
    spec = rules["forwardEvaluations"][day]
    assert (spec["terminal"], spec["terminalCloseUtc"], spec["horizon"]) == (
        registration["terminal"], registration["terminalCloseUtc"], registration["scoreHorizon"])
    assert datetime.fromisoformat(style_receipt["frozenAtUtc"]) <= datetime.fromisoformat(fixed["frozenAtUtc"]) < (
        datetime.fromisoformat(spec["terminalCloseUtc"]))
    assert style_receipt["objects"]["forward-styles.json"] == fixed["forwardStyleForecastSha256"]
    return fixed["marketByDate"][day], rules["pairedMethods"]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    before = modes.add_parser("freeze")
    before.add_argument("workbook", type=Path)
    before.add_argument("frozen_at")
    after = modes.add_parser("score")
    for name in ("capped", "march", "january", "june", "june_audit", "legacy_forecast", "legacy_score"):
        after.add_argument(name, type=Path)
    args = parser.parse_args()
    config = vars(args).copy()
    action = config.pop("mode")
    print(json.dumps((freeze if action == "freeze" else score)(**config), indent=2, sort_keys=True, allow_nan=False))
