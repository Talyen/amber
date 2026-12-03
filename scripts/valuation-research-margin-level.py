"""Compare normalized and persistent operating margin levels on the large-company roster."""

import argparse
import json
from pathlib import Path
import runpy
from statistics import fmean, median


HERE = Path(__file__).resolve().parent
TRAILING = runpy.run_path(str(HERE / "valuation-research-trailing-multiple.py"))
PERSISTENCE = runpy.run_path(str(HERE / "valuation-research-margin-persistence.py"))
READ, HASH, RESEARCH, pinned, ENTERPRISE, DURABLE, STYLE, RANKING = (
    TRAILING[key] for key in ("READ", "HASH", "RESEARCH", "pinned", "ENTERPRISE", "DURABLE", "STYLE", "RANKING"))
REGISTER = RESEARCH / "fair-value-margin-level-registration.json"
RECEIPT = RESEARCH / "fair-value-margin-level-receipt.json"
CAPPED, GARP = TRAILING["CAPPED"], TRAILING["GARP"]
NORMALIZED, PERSISTENT = "normalizedMarginLevelCapped", "persistentMarginLevelCapped"
VARIANTS = (NORMALIZED, PERSISTENT)
METHODS = (CAPPED, *VARIANTS, "upsideProtected", "fixed10")


def plan():
    rules = READ(REGISTER)
    pinned(TRAILING["REGISTER"], rules["trailingMultipleRegistrationSha256"])
    pinned(PERSISTENCE["REGISTER"], rules["marginPersistenceRegistrationSha256"])
    return TRAILING["plan"]()


def margin_levels(row, basis, facts, formation):
    comparable = PERSISTENCE["comparable_annual_periods"](facts, formation)
    if comparable is None:
        return None
    history, dates = comparable
    sales_per_share = fmean(row["facts"][when]["revenue"] * 365.2425 / row["facts"][when]["days"] /
                            row["shareEvidence"][when] for when in DURABLE["PERIODS"])
    recent_margin = basis["eps"] / sales_per_share
    annual_margins = [entry["op"] / entry["sales"] for entry in history]
    normalized = median(annual_margins) / recent_margin
    trend = PERSISTENCE["margin_trend_from_periods"](history, dates)["trend"]
    persistent = trend != 0 and trend * (recent_margin - annual_margins[0]) >= 0
    return {"recentOperatingMargin": recent_margin, "originalAnnualMargins": annual_margins,
            "persistentChange": persistent, "annualAccessions": [entry["accession"] for entry in history],
            "earningsRatio": {NORMALIZED: normalized, PERSISTENT: 1.0 if persistent else normalized}}


def freeze(formations, facts_root, health_file):
    prior_rules, inputs = plan()
    sample = inputs["fair-value-operating-acceleration-registration.json"]
    health_receipt = inputs["fair-value-recover-balance-receipt.json"]
    health_digest = health_receipt["objects"]["forecasts.json"]
    health = pinned(health_file, health_digest)
    assert health["registrationSha256"] == health_receipt["registrationSha256"]
    issuer_facts = ENTERPRISE["source_facts"](facts_root, inputs["fair-value-enterprise-multiple-registration.json"])
    cap = inputs["fair-value-capped-transfer-registration.json"]["candidates"][CAPPED]
    reversion = inputs["fair-value-business-economics-registration.json"]["medianMultipleLogWeight"]
    audit = inputs["fair-value-formation-coverage-audit.json"]
    cohorts = {}
    for name, spec in sample["cohorts"].items():
        day, files = spec["formation"], spec["files"]
        book, originals, operating = PERSISTENCE["BASE"]["formation_earnings"](formations, name, spec, audit)
        facts = issuer_facts.get(name, issuer_facts["base"])
        evidence = {sid: result for sid, basis in operating.items()
                    if (result := margin_levels(originals[sid], basis, facts.get(originals[sid]["issuerId"], {}), day)) is not None}
        centers = None
        if len(evidence) >= prior_rules["minimumMatchedPeers"]:
            matched_multiple = median(operating[sid]["multiple"] for sid in evidence)
            centers = {method: median(operating[sid]["multiple"] / item["earningsRatio"][method]
                                      for sid, item in evidence.items()) / matched_multiple for method in VARIANTS}
        rows = {}
        for row in health["cohorts"][name]["rows"]:
            if not row["healthy"]:
                continue
            sid = row["securityId"]
            basis = evidence.get(sid) if centers else None
            ratios = {method: basis["earningsRatio"][method] ** (1 - reversion) * centers[method] ** reversion
                      for method in VARIANTS} if basis else dict.fromkeys(VARIANTS, 1.0)
            forecasts = {h: point | {method: ENTERPRISE["capped"](row, point, point[GARP] * ratio, cap)
                                      for method, ratio in ratios.items()} for h, point in row["forecasts"].items()}
            rows[sid] = row | {"forecasts": forecasts, "marginLevelEvidence": basis}
        cohorts[name] = {"formation": day, "sourceForecastSha256": files["forecast.json"], "terminal": book["terminal"],
                         "matchedPeers": len(evidence), "peerMultipleRatios": centers, "rows": rows}
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "healthForecastSha256": health_digest, "cohorts": cohorts}


def score(forecast_file, development):
    _, inputs = plan()
    receipt = READ(RECEIPT)
    book = pinned(forecast_file, receipt["objects"]["forecasts.json"])
    assert book["registrationSha256"] == receipt["registrationSha256"] == HASH(REGISTER.read_bytes())
    sample = inputs["fair-value-operating-acceleration-registration.json"]
    calls = pinned(RESEARCH / "fair-value-undervaluation-registration.json", sample["decisionRulesSha256"])
    ranking = pinned(RANKING["REGISTER"], sample["shortlistRulesSha256"])
    rate, discount = calls["benchmarkRates"][0], calls["minimumDiscount"]
    windows = TRAILING["development_windows"](book, sample, development)
    results = {}
    for horizon, rows in windows.items():
        matched = {day: [row for row in group if row["marginLevelEvidence"]] for day, group in rows.items()}
        results[horizon] = {"fullRoster": STYLE["report_methods"](rows, METHODS, rate, discount, horizon),
                            "withMarginEvidence": STYLE["report_methods"](matched, METHODS, rate, discount, horizon),
                            "sameSize": RANKING["compare"](rows, METHODS, horizon, rate, discount, ranking)}
    five = results[5]
    full, picks = five["fullRoster"], five["sameSize"]["methods"]
    errors, smaller = full["error"], full["withoutLargestEachDate"]
    checks = {method: {
        "lowerPriceError": all(errors[method][metric] < errors[CAPPED][metric] for metric in ("maePp", "rmsePp")),
        "lowerPriceErrorWithoutLargest": smaller[method]["maePp"] < smaller[CAPPED]["maePp"],
        "lowerErrorAcrossMissingOutcomes": full["maeDifferenceVsCappedBounds"][method][1] < 0,
        "sameSizeHitsKept": picks[method]["hits"] >= picks[CAPPED]["hits"],
    } for method in VARIANTS}
    checks[PERSISTENT]["lowerMaeThanPlainNormalization"] = errors[PERSISTENT]["maePp"] < errors[NORMALIZED]["maePp"]
    coverage = {name: {"eligible": len(cohort["rows"]), "peers": cohort["matchedPeers"],
                       "supported": sum(row["marginLevelEvidence"] is not None for row in cohort["rows"].values()),
                       "persistent": sum(bool((row["marginLevelEvidence"] or {}).get("persistentChange"))
                                         for row in cohort["rows"].values())} for name, cohort in book["cohorts"].items()}
    return {"registrationSha256": book["registrationSha256"], "forecastSha256": receipt["objects"]["forecasts.json"],
            "formationCoverage": coverage, "development": results, "advancement": checks,
            "passesDevelopmentGate": {name: all(values.values()) for name, values in checks.items()}}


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
