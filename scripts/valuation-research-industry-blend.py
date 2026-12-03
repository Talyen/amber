"""Test an industry-level valuation combined with the operating lead's company signal."""

import argparse
from collections import defaultdict
import json
import math
from pathlib import Path
import runpy


HERE = Path(__file__).resolve().parent
INDUSTRY = runpy.run_path(str(HERE / "valuation-research-company-industry-errors.py"))
TRAILING = runpy.run_path(str(HERE / "valuation-research-trailing-multiple.py"))
READ, HASH, RESEARCH, pinned, STYLE, RANKING = (TRAILING[key] for key in ("READ", "HASH", "RESEARCH", "pinned", "STYLE", "RANKING"))
REGISTER = RESEARCH / "fair-value-industry-blend-registration.json"
RECEIPT = RESEARCH / "fair-value-industry-blend-receipt.json"
CAPPED, LEAD = TRAILING["CAPPED"], "upsideProtected"
BLEND, FLAT = "industryAnchoredLead", "flatIndustryForecast"
METHODS = (CAPPED, LEAD, BLEND, FLAT, "fixed10")


def plan():
    rules = READ(REGISTER)
    return {name: pinned(RESEARCH / name, digest) for name, digest in rules["inputs"].items()}


def combine(rows, industry_by_security):
    groups = defaultdict(list)
    for row in rows:
        industry = industry_by_security[row["securityId"]]["industry"]
        if industry is not None:
            groups[industry].append(row)
    estimates = {}
    for industry, group in groups.items():
        if len(group) < 2:
            continue
        mean = {method: INDUSTRY["weighted"](group, lambda row: row["forecasts"][method] / row["price"])
                for method in (CAPPED, LEAD)}
        assert min(mean.values()) > 0
        factor = mean[CAPPED] / mean[LEAD]
        assert math.isclose(mean[CAPPED], INDUSTRY["weighted"](group, lambda row: factor * row["forecasts"][LEAD] / row["price"]))
        for row in group:
            estimates[row["securityId"]] = {BLEND: factor * row["forecasts"][LEAD], FLAT: mean[CAPPED] * row["price"],
                                            "industry": industry, "eligiblePeers": len(group)}
    return estimates


def freeze(recovered_path):
    inputs = plan()
    recovery = inputs["fair-value-recover-balance-forward-registration.json"]
    source_digest = recovery["forecastSha256"]
    recovered = pinned(recovered_path, source_digest)
    sample = inputs["fair-value-operating-acceleration-registration.json"]
    cohorts = {}
    for name, scope in sample["cohorts"].items():
        day = scope["formation"]
        original = recovered["cohorts"][name]
        assert original["formation"] == day
        eligible = [row for row in original["rows"] if row["healthy"]]
        industry, proof = INDUSTRY["checked_classifications"](INDUSTRY["CLASSIFICATIONS"], eligible, day)
        assert proof["healthForecastSha256"] == source_digest
        projections = {}
        for horizon in ("3", "5", "7"):
            flat = [row | {"forecasts": row["forecasts"][horizon]} for row in eligible]
            targets = combine(flat, industry)
            for row in flat:
                sid = row["securityId"]
                covered = targets.get(sid)
                forecasts = row["forecasts"] | {method: covered[method] if covered else row["forecasts"][CAPPED] for method in (BLEND, FLAT)}
                company = projections.setdefault(sid, row | {"forecasts": {}, "industryPeers": covered["eligiblePeers"] if covered else None})
                company["forecasts"][horizon] = forecasts
        cohorts[name] = {"formation": day, "terminal": recovery["cohorts"][day]["terminal"],
                         "sourceForecastSha256": scope["files"]["forecast.json"], "rows": projections}
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "healthForecastSha256": source_digest, "cohorts": cohorts}


def score(forecast_path, development):
    inputs = plan()
    receipt = READ(RECEIPT)
    book = pinned(forecast_path, receipt["objects"]["forecasts.json"])
    assert book["registrationSha256"] == receipt["registrationSha256"] == HASH(REGISTER.read_bytes())
    sample = inputs["fair-value-operating-acceleration-registration.json"]
    calls = pinned(RESEARCH / "fair-value-undervaluation-registration.json", sample["decisionRulesSha256"])
    ranking = pinned(RANKING["REGISTER"], sample["shortlistRulesSha256"])
    rate, discount = calls["benchmarkRates"][0], calls["minimumDiscount"]
    windows = TRAILING["development_windows"](book, sample, development)
    results = {}
    for horizon, groups in windows.items():
        supported = {day: [row for row in group if row["industryPeers"] is not None] for day, group in groups.items()}
        results[horizon] = {"fullRoster": STYLE["report_methods"](groups, METHODS, rate, discount, horizon),
                            "withIndustryPeers": STYLE["report_methods"](supported, METHODS, rate, discount, horizon),
                            "sameSize": RANKING["compare"](groups, METHODS, horizon, rate, discount, ranking)}
    five = results[5]
    full, picks = five["fullRoster"], five["sameSize"]["methods"]
    price, without = full["error"], full["withoutLargestEachDate"]
    checks = {"lowerPriceError": all(price[BLEND][metric] < price[CAPPED][metric] for metric in ("maePp", "rmsePp")),
              "lowerMaeThanFlatIndustry": price[BLEND]["maePp"] < price[FLAT]["maePp"],
              "lowerMaeWithoutLargest": without[BLEND]["maePp"] < without[CAPPED]["maePp"],
              "lowerMaeAcrossMissingPrices": full["maeDifferenceVsCappedBounds"][BLEND][1] < 0,
              "sameSizeHitsKept": picks[BLEND]["hits"] >= picks[CAPPED]["hits"]}
    return {"registrationSha256": book["registrationSha256"], "forecastSha256": receipt["objects"]["forecasts.json"],
            "development": results, "advancement": checks, "passesDevelopmentGate": all(checks.values())}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    prepare = modes.add_parser("freeze")
    prepare.add_argument("health", type=Path)
    evaluate = modes.add_parser("score")
    evaluate.add_argument("forecast", type=Path)
    evaluate.add_argument("development", type=Path)
    args = parser.parse_args()
    result = freeze(args.health) if args.mode == "freeze" else score(args.forecast, args.development)
    print(json.dumps(result, indent=2, sort_keys=True, allow_nan=False))
