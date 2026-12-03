"""Test operating-hurdle selection before applying a valuation discount filter."""

import argparse
import json
import math
from pathlib import Path
import runpy
from statistics import median

HERE = Path(__file__).resolve().parent
BASE = runpy.run_path(str(HERE / "valuation-research-growth-scenarios.py"))
UNDERWRITING = runpy.run_path(str(HERE / "valuation-research-shortlist-underwriting.py"))
READ, HASH, RESEARCH, pinned, RECOVERY, ENTERPRISE, STYLE, RANKING = (
    BASE[key] for key in ("READ", "HASH", "RESEARCH", "pinned", "RECOVERY", "ENTERPRISE", "STYLE", "RANKING")
)
REGISTER = RESEARCH / "fair-value-operating-shortlist-registration.json"
RECEIPT = RESEARCH / "fair-value-operating-shortlist-receipt.json"
CAPPED = BASE["CAPPED"]
FADED, REPORTED = "fadedSalesUnderwriting", "reportedSalesUnderwriting"
METHODS = (CAPPED, FADED, REPORTED, "upsideProtected", "growthAtReasonablePrice", "fixed8", "fixed10")


def plan():
    rules = READ(REGISTER)
    return {name: pinned(RESEARCH / name, digest) for name, digest in rules["inputs"].items()}


def operating_values(original, reference, annual, multiple, forecasts, rules, fade, benchmark):
    required = rules["requiredStartingOperatingYears"]
    years = UNDERWRITING["annual_rates"](annual, required)
    if not years or min(period["operatingIncome"] for period in years[:3]) <= 0:
        return None
    row = original | {"annualRecords": annual, "currentMultiple": reference["multiple"],
                      "forecasts": forecasts, "operatingEconomics": None}
    scenario = {"horizons": [5], "compression": rules["combinedValuationStress"]["exitMultipleCompression"],
                "threshold": benchmark["minimumDiscount"]}
    assumptions, projections, _ = UNDERWRITING["operating_scenarios"](row, multiple, scenario)
    case = projections["5"]["exitCases"].get("fiveYearGrowthCompressedExit")
    if not case:
        return None
    starting = math.log1p(assumptions["historicalFiveYearRevenueGrowth"])
    mature = math.log1p(fade["longRunSalesGrowth"])
    persistence = 0.5 ** (1 / fade["salesHalfLifeYears"])
    growth_difference = sum(mature + (starting - mature) * persistence ** year - starting for year in range(5))
    reported = case["sensitivityValueFromReportedSalesGrowth"]
    return {"forecasts": {FADED: reported * math.exp(growth_difference), REPORTED: reported},
            "annualAccessions": [period["accession"] for period in years]}


def freeze(formations, facts_root, recovery_path):
    inputs = plan()
    sample = inputs["fair-value-operating-acceleration-registration.json"]
    recovery = inputs["fair-value-recover-balance-receipt.json"]
    health = pinned(recovery_path, recovery["objects"]["forecasts.json"])
    assert health["registrationSha256"] == recovery["registrationSha256"]
    audit = inputs["fair-value-formation-coverage-audit.json"]
    facts = ENTERPRISE["source_facts"](facts_root, inputs["fair-value-enterprise-multiple-registration.json"])
    rules = inputs["fair-value-shortlist-stress-registration.json"]
    fade = inputs["fair-value-durable-earnings-registration.json"]
    benchmark = pinned(RESEARCH / "fair-value-undervaluation-registration.json", sample["decisionRulesSha256"])
    cap = inputs["fair-value-capped-transfer-registration.json"]["candidates"][CAPPED]
    cohorts = {}
    for name, spec in sample["cohorts"].items():
        day = spec["formation"]
        book, originals, reference = BASE["formation_earnings"](formations, name, spec, audit)
        fact_map = facts.get(name, facts["base"])
        multiple = median(value["multiple"] for value in reference.values())
        roster = {row["securityId"]: row for row in health["cohorts"][name]["rows"] if row["healthy"]}
        for sid, original in originals.items():
            if original["eligible"] and 50e9 <= original["weight"] < 100e9 and sid not in roster:
                roster[sid] = {key: original[key] for key in ("issuerId", "securityId", "price", "weight")} | {
                    "forecasts": RECOVERY["prices"](original, cap), "previouslyHealthy": True}
        rows = {}
        for sid, row in roster.items():
            original = originals[sid]
            assert all(original[field] == row[field] for field in ("issuerId", "price", "weight"))
            annual = ENTERPRISE["ECON"]["annual_history"](fact_map.get(row["issuerId"], {}), day,
                                                        rules["requiredStartingOperatingYears"], verified_debt=True)
            values = operating_values(original, reference[sid], annual, multiple, row["forecasts"], rules, fade, benchmark)
            forecasts = row["forecasts"]["5"]
            ranked = values["forecasts"] if values else dict.fromkeys((FADED, REPORTED), forecasts[CAPPED])
            rows[sid] = row | {"forecasts": {"5": forecasts | ranked}, "underwriting": values}
        cohorts[name] = {"formation": day, "terminal": book["terminal"], "sourceForecastSha256": spec["files"]["forecast.json"],
                         "rows": rows}
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "healthForecastSha256": recovery["objects"]["forecasts.json"],
            "cohorts": cohorts}


def score(forecast, development):
    inputs = plan()
    receipt = READ(RECEIPT)
    digest = receipt["objects"]["forecasts.json"]
    book = pinned(forecast, digest)
    assert book["registrationSha256"] == receipt["registrationSha256"] == HASH(REGISTER.read_bytes())
    sample = inputs["fair-value-operating-acceleration-registration.json"]
    calls = pinned(RESEARCH / "fair-value-undervaluation-registration.json", sample["decisionRulesSha256"])
    rank = pinned(RESEARCH / "fair-value-shortlist-ranking-registration.json", sample["shortlistRulesSha256"])
    rate, discount = calls["benchmarkRates"][0], calls["minimumDiscount"]
    five_only = book | {"cohorts": {key: cohort for key, cohort in book["cohorts"].items()
                                    if sample["cohorts"][key].get("development", {}).get("horizon") == 5}}
    dates = BASE["TRIAL"]["development_windows"](five_only, sample, development)[5]
    results = {}
    for cutoff in (100_000_000_000, 50_000_000_000):
        eligible = {day: [row for row in rows if row["weight"] >= cutoff] for day, rows in dates.items()}
        verified = {day: [row for row in rows if row["underwriting"] is not None] for day, rows in eligible.items()}
        results[str(cutoff)] = {key: {"rankedShortlists": RANKING["compare"](group, METHODS, 5, rate, discount, rank),
                                     "priceAndCalls": STYLE["report_methods"](group, METHODS, rate, discount, 5)}
                               for key, group in (("eligible", eligible), ("comparableOperatingHistory", verified))}
    primary = results["100000000000"]["eligible"]["rankedShortlists"]["methods"]
    candidate = primary[FADED]
    advance = (all(candidate["hits"] > primary[method]["hits"] and
                   candidate["matchedCapitalRecall"] > primary[method]["matchedCapitalRecall"]
                   for method in (CAPPED, "marketCapitalization")) and candidate["extraHitBounds"][0] > 0)
    return {"forecastSha256": digest, "development": results, "advanceSelectionCandidate": advance}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    build = modes.add_parser("freeze")
    for name in ("formations", "facts", "health"):
        build.add_argument(name, type=Path)
    evaluate = modes.add_parser("score")
    evaluate.add_argument("forecast", type=Path)
    evaluate.add_argument("development", type=Path)
    args = parser.parse_args()
    output = freeze(args.formations, args.facts, args.health) if args.mode == "freeze" else score(args.forecast, args.development)
    print(json.dumps(output, indent=2, sort_keys=True, allow_nan=False))
