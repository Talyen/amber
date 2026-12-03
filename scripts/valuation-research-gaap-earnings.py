"""Replay P/E and operating earnings valuations on the same company inputs."""

import argparse
import json
import math
from pathlib import Path
import runpy
from statistics import fmean, median


HERE = Path(__file__).resolve().parent
TRAILING = runpy.run_path(str(HERE / "valuation-research-trailing-multiple.py"))
READ, HASH, RESEARCH, pinned, ENTERPRISE, RECOVERY, DURABLE, STYLE, RANKING = (
    TRAILING[key] for key in ("READ", "HASH", "RESEARCH", "pinned", "ENTERPRISE", "RECOVERY", "DURABLE", "STYLE", "RANKING"))
REGISTRATION = RESEARCH / "fair-value-gaap-earnings-registration.json"
RECEIPT = RESEARCH / "fair-value-gaap-earnings-receipt.json"
CAPPED, GARP = TRAILING["CAPPED"], TRAILING["GARP"]
OPERATING, PE_ONLY, CANDIDATE = "matchedOperatingCapped", "gaapMultipleCapped", "gaapEarningsCapped"
METHODS = (CAPPED, OPERATING, PE_ONLY, CANDIDATE, "upsideProtected", "fixed10")


def plan():
    rules = READ(REGISTRATION)
    pinned(TRAILING["REGISTER"], rules["trailingMultipleRegistrationSha256"])
    prior_rules, inputs = TRAILING["plan"]()
    return rules, prior_rules, inputs


def gaap_basis(row, filing, facts, tags):
    periods = TRAILING["filing_periods"](row, filing, facts)
    if periods is None:
        return None
    spans = [(periods[when]["start"], periods[when]["end"]) for when in DURABLE["PERIODS"]]
    for tag in tags:
        amounts = TRAILING["TRAILING"]["by_span"](fact for fact in facts.get(tag, {}).get("units", {}).get("USD", [])
                                                 if fact["accn"] == filing["accession"] and fact["filed"] == filing["filed"]
                                                 and fact["form"] == filing["form"] and fact.get("start"))
        if not all(span in amounts for span in spans):
            continue
        income = [amounts[span] for span in spans]
        if min(income) <= 0:
            return None
        eps = [value * 365.2425 / periods[when]["days"] / row["shareEvidence"][when]
               for when, value in zip(DURABLE["PERIODS"], income, strict=True)]
        earnings = fmean(eps)
        return {"earnings": earnings, "growth": math.log(eps[0] / eps[1]), "multiple": row["price"] / earnings,
                "gaapTag": tag, "accession": filing["accession"], "reportedIncome": income, "periods": spans}
    return None


def model_price(basis, center, growth, center_growth, horizon, economics):
    active = DURABLE["limit"](growth - center_growth, economics["maxRelativeOperatingLogGrowth"])
    duration = DURABLE["decay_sum"](economics["operatingGrowthHalfLifeYears"], horizon)
    terminal_multiple = basis["multiple"] * (center / basis["multiple"]) ** economics["medianMultipleLogWeight"]
    return basis["earnings"] * 1.10 ** horizon * math.exp(active * duration) * terminal_multiple


def freeze(formations, facts_root, health_file):
    rules, prior_rules, inputs = plan()
    sample = inputs["fair-value-operating-acceleration-registration.json"]
    health_receipt = inputs["fair-value-recover-balance-receipt.json"]
    health_digest = health_receipt["objects"]["forecasts.json"]
    health = pinned(health_file, health_digest)
    assert health["registrationSha256"] == health_receipt["registrationSha256"]
    company_facts = ENTERPRISE["source_facts"](facts_root, inputs["fair-value-enterprise-multiple-registration.json"],
                                                extra_tags=rules["incomeTags"])
    economics = inputs["fair-value-business-economics-registration.json"]
    cap = inputs["fair-value-capped-transfer-registration.json"]["candidates"][CAPPED]
    audit = inputs["fair-value-formation-coverage-audit.json"]
    cohorts = {}
    for name, spec in sample["cohorts"].items():
        day, files = spec["formation"], spec["files"]
        book = pinned(formations / name / "forecast.json", files["forecast.json"])
        data = pinned(formations / name / "financials.json", files["financials.json"])
        formation_rules = pinned(RESEARCH / f"fair-value-broad-{name}-registration.json", book["registrationSha256"])
        prepared, originals = RECOVERY["recalculate_split_formation"](data, day, book["rows"], audit, formation_rules)
        original_basis = {sid: basis for sid, row in originals.items()
                          if row.get("forecasts") and (basis := DURABLE["operating_basis"](row)) is not None}
        facts = company_facts.get(name, company_facts["base"])
        gaap = {}
        for sid in original_basis:
            filing, row = prepared[sid]["filing"], originals[sid]
            assert filing["filed"] <= day
            basis = gaap_basis(row, filing, facts.get(row["issuerId"], {}), rules["incomeTags"])
            if basis is not None:
                gaap[sid] = basis
        operating = {sid: {"earnings": original_basis[sid]["eps"], "growth": original_basis[sid]["opGrowth"],
                           "multiple": original_basis[sid]["multiple"]} for sid in gaap}
        full_peer_multiple = median(row["multiple"] for row in original_basis.values())
        full_peer_growth = median(row["opGrowth"] for row in original_basis.values())
        enough_peers = len(gaap) >= prior_rules["minimumMatchedPeers"]
        medians = {label: {field: median(row[field] for row in peers.values()) for field in ("multiple", "growth")}
                   for label, peers in (("operating", operating), ("gaap", gaap))} if enough_peers else None
        rows = {}
        for row in health["cohorts"][name]["rows"]:
            if not row["healthy"]:
                continue
            sid = row["securityId"]
            forecasts = {}
            for horizon, point in row["forecasts"].items():
                estimates = dict.fromkeys((OPERATING, PE_ONLY, CANDIDATE), point[CAPPED])
                if medians and sid in gaap:
                    years = int(horizon)
                    original_price = model_price(operating[sid], full_peer_multiple, operating[sid]["growth"],
                                                 full_peer_growth, years, economics)
                    assert math.isclose(point[GARP], original_price, rel_tol=1e-11), (day, sid, horizon)
                    bases = [(OPERATING, operating[sid], "operating"), (PE_ONLY, gaap[sid], "operating"),
                             (CANDIDATE, gaap[sid], "gaap")]
                    for method, basis, growth_source in bases:
                        multiple_source = "operating" if method == OPERATING else "gaap"
                        current = (operating if growth_source == "operating" else gaap)[sid]
                        target = model_price(basis, medians[multiple_source]["multiple"], current["growth"],
                                             medians[growth_source]["growth"], years, economics)
                        estimates[method] = ENTERPRISE["capped"](row, point, target, cap)
                forecasts[horizon] = point | estimates
            rows[sid] = row | {"forecasts": forecasts, "gaapBasis": gaap.get(sid) if medians else None}
        cohorts[name] = {"formation": day, "sourceForecastSha256": spec["files"]["forecast.json"], "terminal": book["terminal"],
                         "matchedPeers": len(gaap), "peerMedians": medians, "rows": rows}
    return {"registrationSha256": HASH(REGISTRATION.read_bytes()), "healthForecastSha256": health_digest, "cohorts": cohorts}


def score(forecast_file, development):
    _, _, inputs = plan()
    receipt = READ(RECEIPT)
    book = pinned(forecast_file, receipt["objects"]["forecasts.json"])
    assert book["registrationSha256"] == receipt["registrationSha256"] == HASH(REGISTRATION.read_bytes())
    sample = inputs["fair-value-operating-acceleration-registration.json"]
    calls = pinned(RESEARCH / "fair-value-undervaluation-registration.json", sample["decisionRulesSha256"])
    ranking = pinned(RANKING["REGISTER"], sample["shortlistRulesSha256"])
    rate, discount = calls["benchmarkRates"][0], calls["minimumDiscount"]
    windows = TRAILING["development_windows"](book, sample, development)
    results = {}
    for horizon, rows in windows.items():
        matched = {day: [row for row in group if row["gaapBasis"] is not None] for day, group in rows.items()}
        results[horizon] = {"fullRoster": STYLE["report_methods"](rows, METHODS, rate, discount, horizon),
                            "matchedGaapBasis": STYLE["report_methods"](matched, METHODS, rate, discount, horizon),
                            "sameSize": RANKING["compare"](rows, METHODS, horizon, rate, discount, ranking)}
    five = results[5]
    full, picks = five["fullRoster"], five["sameSize"]["methods"]
    checks = {
        "lowerPriceError": all(full["error"][CANDIDATE][metric] < full["error"][control][metric]
                               for metric in ("maePp", "rmsePp") for control in (CAPPED, OPERATING)),
        "lowerPriceErrorWithoutLargest": full["withoutLargestEachDate"][CANDIDATE]["maePp"] < full["withoutLargestEachDate"][CAPPED]["maePp"],
        "lowerErrorAcrossMissingOutcomes": full["maeDifferenceVsCappedBounds"][CANDIDATE][1] < 0,
        "sameSizeHitsKept": picks[CANDIDATE]["hits"] >= picks[CAPPED]["hits"],
    }
    coverage = {name: {"eligible": len(cohort["rows"]), "peers": cohort["matchedPeers"],
                       "gaapBasis": sum(row["gaapBasis"] is not None for row in cohort["rows"].values())}
                for name, cohort in book["cohorts"].items()}
    return {"registrationSha256": book["registrationSha256"], "forecastSha256": receipt["objects"]["forecasts.json"],
            "formationCoverage": coverage, "development": results, "advancement": checks,
            "passesDevelopmentGate": all(checks.values())}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    prepare = actions.add_parser("freeze")
    for arg in ("formations", "facts", "health"):
        prepare.add_argument(arg, type=Path)
    evaluate = actions.add_parser("score")
    evaluate.add_argument("forecast", type=Path)
    evaluate.add_argument("development", type=Path)
    args = parser.parse_args()
    result = freeze(args.formations, args.facts, args.health) if args.action == "freeze" else score(args.forecast, args.development)
    print(json.dumps(result, indent=2, sort_keys=True, allow_nan=False))
