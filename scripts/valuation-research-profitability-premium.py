"""Test the persistence of starting valuation premiums at profitable operators."""

import argparse
import json
import math
from pathlib import Path
import runpy
from statistics import median

SCRIPTS = Path(__file__).resolve().parent
TRIAL = runpy.run_path(str(SCRIPTS / "valuation-research-trailing-multiple.py"))
READ, HASH, RESEARCH, pinned = (TRIAL[key] for key in ("READ", "HASH", "RESEARCH", "pinned"))
ENTERPRISE, RECOVERY, DURABLE, STYLE, RANKING = (
    TRIAL[key] for key in ("ENTERPRISE", "RECOVERY", "DURABLE", "STYLE", "RANKING"))
CAPPED, GARP = TRIAL["CAPPED"], TRIAL["GARP"]
CONDITIONAL = "profitabilityPremiumCapped"
UNIFORM = "uniformPremiumCapped"
METHODS = (CAPPED, CONDITIONAL, UNIFORM, "fixed8", "fixed10", "upsideProtected")
REGISTER = RESEARCH / "fair-value-profitability-premium-registration.json"
RECEIPT = RESEARCH / "fair-value-profitability-premium-receipt.json"


def plan():
    rules = READ(REGISTER)
    return rules, {name: pinned(RESEARCH / name, digest) for name, digest in rules["inputs"].items()}


def gross_profitability(facts, day):
    annuals = ENTERPRISE["ECON"]["annual_history"](facts, day, 2)
    if len(annuals) != 2 or any(r.get("assets", 0) <= 0 or "gross" not in r for r in annuals):
        return None
    return [{key: row[key] for key in ("accession", "filed", "end", "gross", "assets")} |
            {"ratio": row["gross"] / row["assets"]} for row in annuals]


def freeze(formations, facts, health):
    rules, inputs = plan()
    recovery = inputs["fair-value-recover-balance-receipt.json"]
    sample = inputs["fair-value-operating-acceleration-registration.json"]
    health_pin = recovery["objects"]["forecasts.json"]
    book = pinned(health, health_pin)
    assert book["registrationSha256"] == recovery["registrationSha256"]
    company_facts = ENTERPRISE["source_facts"](facts, inputs["fair-value-enterprise-multiple-registration.json"])
    coverage = inputs["fair-value-formation-coverage-audit.json"]
    economics = inputs["fair-value-business-economics-registration.json"]
    convergence = economics["medianMultipleLogWeight"]
    cap = inputs["fair-value-capped-transfer-registration.json"]["candidates"][CAPPED]
    cohorts = {}
    for name, spec in sample["cohorts"].items():
        files, day = spec["files"], spec["formation"]
        original = pinned(formations / name / "forecast.json", files["forecast.json"])
        prepared = pinned(formations / name / "financials.json", files["financials.json"])
        config = pinned(RESEARCH / f"fair-value-broad-{name}-registration.json", original["registrationSha256"])
        assert (original["formation"], original["inputSha256"]) == (day, files["financials.json"])
        _, rebuilt = RECOVERY["recalculate_split_formation"](prepared, day, original["rows"], coverage, config)
        bases = {sid: basis for sid, row in rebuilt.items() if row.get("forecasts")
                 and (basis := DURABLE["operating_basis"](row)) is not None}
        peer_multiple = median(base["multiple"] for base in bases.values())
        peer_growth = median(base["opGrowth"] for base in bases.values())
        screened = [r for r in book["cohorts"][name]["rows"] if r["healthy"]]
        fact_map = company_facts.get(name, company_facts["base"])
        measured = {r["securityId"]: evidence for r in screened
                    if (evidence := gross_profitability(fact_map.get(r["issuerId"], {}), day)) is not None}
        medians = None
        if len(measured) >= rules["minimumProfitabilityPeers"]:
            medians = [median(annual["ratio"] for annual in filings)
                       for filings in zip(*measured.values(), strict=True)]
        rows = {}
        for row in screened:
            sid = row["securityId"]
            base = bases[sid]
            ratio = peer_multiple / base["multiple"]
            evidence = measured.get(sid)
            persistent_profitability = bool(evidence and medians and all(
                annual["ratio"] >= threshold for annual, threshold in zip(evidence, medians, strict=True)))
            premium = ratio < 1
            faster_growth = DURABLE["limit"](
                base["opGrowth"] - peer_growth, economics["maxRelativeOperatingLogGrowth"])
            forecasts = {}
            for horizon, point in row["forecasts"].items():
                years = int(horizon)
                decay = DURABLE["decay_sum"](economics["operatingGrowthHalfLifeYears"], years)
                flat_multiple_price = point["fixed10"] * math.exp(faster_growth * decay)
                assert math.isclose(point[GARP], flat_multiple_price * ratio ** convergence, rel_tol=1e-11)
                uniform_price = (flat_multiple_price * ratio ** (convergence * rules["convergenceScale"])
                                 if premium else point[GARP])
                conditional_price = uniform_price if persistent_profitability else point[GARP]
                forecasts[horizon] = point | {
                    CONDITIONAL: ENTERPRISE["capped"](row, point, conditional_price, cap),
                    UNIFORM: ENTERPRISE["capped"](row, point, uniform_price, cap),
                }
                assert math.isclose(point[CAPPED], ENTERPRISE["capped"](row, point, point[GARP], cap), rel_tol=1e-12)
            rows[sid] = row | {"forecasts": forecasts, "grossProfitability": evidence,
                               "persistentProfitability": persistent_profitability, "startingMultiplePremium": premium}
        cohorts[name] = {"formation": day, "sourceForecastSha256": files["forecast.json"],
                         "grossProfitabilityMedians": medians, "rows": rows}
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "healthForecastSha256": health_pin, "cohorts": cohorts}


def score(forecast, development):
    _, inputs = plan()
    receipt = READ(RECEIPT)
    digest = receipt["objects"]["forecasts.json"]
    book = pinned(forecast, digest)
    assert book["registrationSha256"] == receipt["registrationSha256"] == HASH(REGISTER.read_bytes())
    sample = inputs["fair-value-operating-acceleration-registration.json"]
    calls = pinned(RESEARCH / "fair-value-undervaluation-registration.json", sample["decisionRulesSha256"])
    rank = pinned(RESEARCH / "fair-value-shortlist-ranking-registration.json", sample["shortlistRulesSha256"])
    rate, discount = calls["benchmarkRates"][0], calls["minimumDiscount"]
    windows = TRIAL["development_windows"](book, sample, development)
    results = {h: {"priceAndCalls": STYLE["report_methods"](rows, METHODS, rate, discount, h),
                   "sameSize": RANKING["compare"](rows, METHODS, h, rate, discount, rank)}
               for h, rows in windows.items()}
    prices = results[5]["priceAndCalls"]
    error, sensitivity = prices["error"], prices["withoutLargestEachDate"]
    hits = results[5]["sameSize"]["methods"]
    advance = all(
        all(error[CONDITIONAL][metric] < error[control][metric] for metric in ("maePp", "rmsePp"))
        and sensitivity[CONDITIONAL]["maePp"] < sensitivity[control]["maePp"]
        and hits[CONDITIONAL]["hits"] >= hits[control]["hits"]
        for control in (CAPPED, UNIFORM))
    coverage = {}
    for cohort in book["cohorts"].values():
        rows = cohort["rows"].values()
        coverage[cohort["formation"]] = {
            "eligible": len(rows), "verifiedTwoAnnuals": sum(r["grossProfitability"] is not None for r in rows),
            "premium": sum(r["startingMultiplePremium"] for r in rows),
            "premiumWithPersistentProfitability": sum(
                r["startingMultiplePremium"] and r["persistentProfitability"] for r in rows),
            "changedFiveYearForecasts": sum(
                r["forecasts"]["5"][CONDITIONAL] > r["forecasts"]["5"][CAPPED] for r in rows),
        }
    return {"forecastSha256": digest, "coverage": coverage, "development": results, "advanceCandidate": advance}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    prepare = modes.add_parser("freeze")
    for name in ("formations", "facts", "health"):
        prepare.add_argument(name, type=Path)
    evaluate = modes.add_parser("score")
    evaluate.add_argument("forecast", type=Path)
    evaluate.add_argument("development", type=Path)
    args = parser.parse_args()
    result = freeze(args.formations, args.facts, args.health) if args.mode == "freeze" else score(args.forecast, args.development)
    print(json.dumps(result, indent=2, sort_keys=True, allow_nan=False))
