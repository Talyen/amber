"""Freeze and evaluate operating-company valuation styles before their terminal closes."""

import argparse
from collections import Counter
from datetime import datetime
import json
import math
from pathlib import Path
import runpy

HERE = Path(__file__).resolve().parent
STYLE = runpy.run_path(str(HERE / "valuation-research-broad-adaptive-style.py"))
RANGES, RESEARCH, READ, HASH = (STYLE[key] for key in ("RANGES", "RESEARCH", "READ", "HASH"))
CAPS = RANGES["CAPS"]
REGISTER = RESEARCH / "fair-value-forward-style-registration.json"
RECEIPT = RESEARCH / "fair-value-forward-style-receipt.json"
THREE_YEAR_REGISTER = RESEARCH / "fair-value-broad-december-2023-styles-registration.json"


def freeze_styles(december_forecast, december_financials, sources, development_styles):
    rules = READ(REGISTER)
    params = STYLE["registered_rules"](rules)
    data = STYLE["read_facts"](sources, rules["decemberSourceFiles"])
    old = RANGES["verified"](development_styles, rules["existingForecastsSha256"])
    original_reg = STYLE["REGISTRATION"]
    assert old["registrationSha256"] == HASH(original_reg.read_bytes())
    capped_candidates = READ(CAPS["REGISTER"])["candidates"]
    december_day = "2021-12-31"
    evaluations = {}
    for start, spec in rules["registeredEvaluations"].items():
        if start == december_day:
            book = RANGES["verified"](december_forecast, spec["originalForecastSha256"])
            financials = RANGES["verified"](december_financials, spec["financialsSha256"])
            assert book["formation"] == start and book["inputSha256"] == spec["financialsSha256"]
            assert book["registrationSha256"] == spec["formationRegistrationSha256"]
            rows, issuers = STYLE["formation_styles"](book, financials, data, params)
            assert issuers == data.keys()
            h = spec["horizon"]
            for row in book["rows"]:
                if not row["eligible"]:
                    continue
                capped = CAPS["prepared"](row, h, capped_candidates)["forecasts"][str(h)]
                estimates = rows[row["securityId"]]["forecasts"][str(h)]
                estimates.update({name: capped[name] for name in capped_candidates})
        else:
            anchor = old["cohorts"][spec["name"]]
            assert anchor["formation"] == start and anchor["forecastSha256"] == spec["originalForecastSha256"]
            rows = anchor["rows"]
        evaluations[start] = spec | {"rows": rows}
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "evaluations": evaluations}


def freeze_standalone(forecast, financials, sources, registration):
    rules = READ(registration)
    start, = rules["registeredEvaluations"]
    spec = rules["registeredEvaluations"][start]
    book = RANGES["verified"](forecast, spec["originalForecastSha256"])
    preparation = RANGES["verified"](financials, spec["financialsSha256"])
    assert book["formation"] == start and book["inputSha256"] == spec["financialsSha256"]
    assert book["registrationSha256"] == preparation["registrationSha256"] == spec["formationRegistrationSha256"]
    facts = STYLE["read_facts"](sources, rules["sourceFiles"])
    rows, issuers = STYLE["formation_styles"](book, preparation, facts, STYLE["registered_rules"](rules))
    assert issuers == facts.keys()
    horizon = str(spec["horizon"])
    for row in book["rows"]:
        if row["eligible"]:
            values = rows[row["securityId"]]["forecasts"][horizon]
            for method in ("quarterBlendCappedAt20Pct", "equalBlendCappedAt40Pct"):
                values[method] = row["forecasts"][horizon][method]
    return {"registrationSha256": HASH(registration.read_bytes()), "evaluations": {start: spec | {"rows": rows}}}


def reviewed_forecasts(style_path, common, registration, original):
    if "styleRegistrationSha256" in original:
        filing = original.get("styleRegistrationFile", THREE_YEAR_REGISTER.name)
        assert Path(filing).name == filing
        rules = RANGES["verified"](RESEARCH / filing, original["styleRegistrationSha256"])
        receipt = original | {"registrationSha256": original["styleRegistrationSha256"]}
    else:
        rules = READ(REGISTER)
        receipt = READ(RECEIPT)
        assert receipt["registrationSha256"] == HASH(REGISTER.read_bytes())
    STYLE["registered_rules"](rules)
    stage = RANGES["verified"](style_path, receipt["objects"]["forward-styles.json"])
    assert stage["registrationSha256"] == receipt["registrationSha256"]
    start, h = registration["formation"], registration["scoreHorizon"]
    spec, forecast = rules["registeredEvaluations"][start], stage["evaluations"][start]
    assert {key: forecast[key] for key in spec} == spec
    assert (spec["horizon"], spec["terminal"], spec["terminalCloseUtc"]) == (
        h, registration["terminal"], registration["terminalCloseUtc"])
    assert spec["originalForecastSha256"] == original["objects"]["forecast.json"]
    assert spec["formationRegistrationSha256"] == original["registrationSha256"]
    assert datetime.fromisoformat(original["frozenAtUtc"]) <= datetime.fromisoformat(receipt["frozenAtUtc"]) < (
        datetime.fromisoformat(registration["terminalCloseUtc"]))
    rows = forecast["rows"]
    assert rows.keys() == {row["securityId"] for row in common}
    compare = []
    for row in common:
        style = rows[row["securityId"]]
        assert all(style[key] == row[key] for key in ("price", "weight", "issuerId"))
        values = style["forecasts"][str(h)]
        controls = row["forecasts"][str(h)]
        assert all(math.isclose(values[name], controls[name], rel_tol=1e-12) for name in values.keys() & controls.keys())
        assert all(values[name] is not None and math.isfinite(values[name]) for name in rules["primary"])
        compare.append(row | {"forecasts": values, "adaptiveRoute": style["adaptiveRoute"]})
    return rules, receipt, compare


def preflight(style_path, common, registration, original, stress_path=None, range_path=None):
    rules, receipt, rows = reviewed_forecasts(style_path, common, registration, original)
    methods = set(rules["primary"]) | {name for names in rules["styleChecks"].values() for name in names}
    report = {"forecastSha256": receipt["objects"]["forward-styles.json"], "frozenAtUtc": receipt["frozenAtUtc"],
              "healthyCompanies": len(rows), "forecastCounts": {str(cap): {
                  name: sum(row["weight"] >= cap and row["forecasts"][name] is not None for row in rows)
                  for name in methods
              } for cap in rules["capitalizationCuts"]},
              "adaptiveRoutes": dict(Counter(row["adaptiveRoute"] for row in rows))}
    if stress_path:
        stress = runpy.run_path(str(HERE / "valuation-research-shortlist-stress.py"))
        report["shortlistStress"] = stress["review"](stress_path, registration, rows)
    if range_path:
        ranges = runpy.run_path(str(HERE / "valuation-research-range-dispersion.py"))
        report["rangeDispersion"] = ranges["review"](range_path, registration, receipt, rows)
    coverage = runpy.run_path(str(HERE / "valuation-research-method-coverage.py"))
    report["methodCoverage"] = coverage["preflight"](rows, registration["scoreHorizon"], registration["terminalCloseUtc"])
    if "styleRegistrationSha256" in receipt:
        return report
    market_transfer = runpy.run_path(str(HERE / "valuation-research-market-cape-transfer.py"))
    market, adjusted = market_transfer["forward_market"](registration, receipt)
    families = runpy.run_path(str(HERE / "valuation-research-valuation-family.py"))
    family_rules, _ = families["plan"]()
    family_evidence = families["review_forward"](rows, registration, receipt, family_rules)
    decision = runpy.run_path(str(HERE / "valuation-research-forward-decision.py"))
    return report | {"marketValuation": {"basis": market, "pairedMethods": adjusted},
                     "valuationFamilies": family_evidence,
                     "companyDecision": decision["preflight"](rows, registration, receipt)}


def evaluate(verified_styles, registration, prices, index_ratio, symbols, stress_path=None, range_path=None, *, include_size_bounds=False):
    horizon, formation = registration["scoreHorizon"], registration["formation"]
    rules, receipt, rows = verified_styles
    standalone = "styleRegistrationSha256" in receipt
    rate_rules = READ(STYLE["ECONOMICS"]["CALLS"]["REGISTRATION"])
    rate, discount = rate_rules["benchmarkRates"][0], rate_rules["minimumDiscount"]
    ranking = runpy.run_path(str(HERE / "valuation-research-shortlist-ranking.py"))
    ranking_rules = READ(ranking["REGISTER"])
    if not standalone:
        market_transfer = runpy.run_path(str(HERE / "valuation-research-market-cape-transfer.py"))
        market, adjusted = market_transfer["forward_market"](registration, receipt)
    priced = [row | {"name": symbols.get(row["securityId"], row["securityId"]), "indexRatio": index_ratio,
                     "observed": prices[row["securityId"]]["observed"][str(horizon)]} for row in rows]
    comparisons = {}
    for cap in rules["capitalizationCuts"]:
        group = [row for row in priced if row["weight"] >= cap]
        comparisons[str(cap)] = {
            "primary": STYLE["report_methods"]({formation: group}, rules["primary"], rate, discount, horizon),
            "styles": {name: STYLE["report_methods"]({formation: group}, rules["controlForStyleChecks"] + styles,
                                                     rate, discount, horizon)
                       for name, styles in rules["styleChecks"].items()},
        }
        if not standalone:
            comparisons[str(cap)]["marketValuation"] = market_transfer["measure"](
                {formation: group}, {formation: market}, adjusted, horizon, rate, discount)
        if cap == ranking_rules["minimumCapitalization"] or include_size_bounds:
            core = ranking_rules["coreMethods"]
            rankings = comparisons[str(cap)]["equalSizeShortlists"] = {
                "formation": ranking["compare"]({formation: group}, core + ranking_rules["adaptiveMethods"], horizon,
                                               rate, discount, ranking_rules, include_size_bounds=include_size_bounds),
            }
            if cap == ranking_rules["minimumCapitalization"]:
                cash = ranking_rules["cashMethod"]
                cash_common = [row for row in group if row["forecasts"][cash] is not None]
                rankings["ownerCashCommonCoverage"] = ranking["compare"](
                    {formation: cash_common}, [*core, cash], horizon, rate, discount, ranking_rules)
    report = {"formation": formation, "terminal": registration["terminal"], "horizon": horizon,
              "forecastSha256": receipt["objects"]["forward-styles.json"], "comparisons": comparisons}
    if stress_path:
        stress = runpy.run_path(str(HERE / "valuation-research-shortlist-stress.py"))
        report["shortlistStress"] = stress["review"](stress_path, registration, priced, with_outcomes=True)
    if range_path:
        ranges = runpy.run_path(str(HERE / "valuation-research-range-dispersion.py"))
        report["rangeDispersion"] = ranges["review"](range_path, registration, receipt, priced, with_outcomes=True)
    coverage = runpy.run_path(str(HERE / "valuation-research-method-coverage.py"))
    report["methodCoverage"] = coverage["forward"](formation, priced, horizon, registration["terminalCloseUtc"])
    if standalone:
        return report
    families = runpy.run_path(str(HERE / "valuation-research-valuation-family.py"))
    family_rules, family_inputs = families["plan"]()
    family_evidence = families["review_forward"](rows, registration, receipt, family_rules)
    decision = runpy.run_path(str(HERE / "valuation-research-forward-decision.py"))
    return report | {"valuationFamilies": family_evidence | {"comparisons": families["measured"](
                {formation: priced}, horizon, family_rules, family_inputs["fair-value-shortlist-ranking-registration.json"])},
            "companyDecision": decision["evaluate"](priced, registration, receipt)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("december_forecast", "december_financials", "sources"):
        parser.add_argument(name, type=Path)
    parser.add_argument("development_styles", type=Path, nargs="?")
    standalone = parser.add_mutually_exclusive_group()
    standalone.add_argument("--three-year", action="store_true")
    standalone.add_argument("--standalone", type=Path)
    args = parser.parse_args()
    registration = THREE_YEAR_REGISTER if args.three_year else args.standalone
    if bool(registration) == bool(args.development_styles):
        parser.error("Supply either the original development styles file or a standalone registration.")
    options = args.december_forecast, args.december_financials, args.sources
    result = freeze_standalone(*options, registration) if registration else freeze_styles(*options, args.development_styles)
    print(json.dumps(result, indent=2, sort_keys=True, allow_nan=False))
