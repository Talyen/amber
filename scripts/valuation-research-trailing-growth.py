"""Test trailing-year per-share earnings growth with the existing valuation multiple."""

import argparse
import json
import math
from pathlib import Path
import runpy
from statistics import median

HERE = Path(__file__).resolve().parent
TRIAL = runpy.run_path(str(HERE / "valuation-research-trailing-multiple.py"))
READ, HASH, RESEARCH, pinned, RECOVERY, ENTERPRISE, DURABLE, STYLE, RANKING = (
    TRIAL[key] for key in ("READ", "HASH", "RESEARCH", "pinned", "RECOVERY", "ENTERPRISE", "DURABLE", "STYLE", "RANKING")
)
REGISTER = RESEARCH / "fair-value-trailing-growth-registration.json"
RECEIPT = RESEARCH / "fair-value-trailing-growth-receipt.json"
CAPPED, GARP = TRIAL["CAPPED"], TRIAL["GARP"]
GROWTH, CANDIDATE = "trailingOperatingGrowth", "trailingGrowthCapped"
METHODS = (CAPPED, CANDIDATE, GARP, GROWTH, "upsideProtected", "fixed8", "fixed10")


def plan():
    rules = READ(REGISTER)
    return rules, {name: pinned(RESEARCH / name, digest) for name, digest in rules["inputs"].items()}


def growth_correction(row, original, filing, facts, limit):
    trailing = TRIAL["trailing_periods"](row, filing, facts, limit)
    if trailing is None:
        return None
    recent, earlier = (trailing["facts"][when]["operatingIncome"] / trailing["facts"][when]["days"]
                       / row["shareEvidence"][when] for when in ("current", "prior"))
    if min(recent, earlier) <= 0:
        return None
    annual = math.log(recent / earlier)
    return {"trailingLogGrowth": annual, "originalLogGrowth": original["opGrowth"],
            "difference": annual - original["opGrowth"], "evidence": trailing["evidence"]}


def change_in_relative_growth(original, correction, quarterly_median, trailing_shift, cap):
    quarterly = original["opGrowth"] - quarterly_median
    if correction is None or trailing_shift is None:
        return 0.0
    trailing = quarterly + correction["difference"] - trailing_shift
    return DURABLE["limit"](trailing, cap) - DURABLE["limit"](quarterly, cap)


def freeze(formations, facts_root, recovery_path):
    rules, inputs = plan()
    sample = inputs["fair-value-operating-acceleration-registration.json"]
    recovery = inputs["fair-value-recover-balance-receipt.json"]
    prior = pinned(recovery_path, recovery["objects"]["forecasts.json"])
    assert prior["registrationSha256"] == recovery["registrationSha256"]
    audit = inputs["fair-value-formation-coverage-audit.json"]
    facts = ENTERPRISE["source_facts"](facts_root, inputs["fair-value-enterprise-multiple-registration.json"])
    economics = inputs["fair-value-business-economics-registration.json"]
    cap_rule = inputs["fair-value-capped-transfer-registration.json"]["candidates"][CAPPED]
    revision_limit = inputs["fair-value-trailing-earnings-registration.json"]["maximumComparableRelativeRevision"]
    cohorts = {}
    for name, spec in sample["cohorts"].items():
        files, day = spec["files"], spec["formation"]
        book = pinned(formations / name / "forecast.json", files["forecast.json"])
        financials = pinned(formations / name / "financials.json", files["financials.json"])
        formation_record = pinned(RESEARCH / f"fair-value-broad-{name}-registration.json", book["registrationSha256"])
        prepared, originals = RECOVERY["recalculate_split_formation"](financials, day, book["rows"], audit, formation_record)
        reference = {sid: basis for sid, row in originals.items() if row.get("forecasts")
                     and (basis := DURABLE["operating_basis"](row)) is not None}
        peer_growth = median(issuer["opGrowth"] for issuer in reference.values())
        peer_multiple = median(issuer["multiple"] for issuer in reference.values())
        fact_map = facts.get(name, facts["base"])
        evidence = {}
        for sid, baseline in reference.items():
            row, filing = originals[sid], prepared[sid]["filing"]
            if row["forecasts"]["5"][GARP] is None:
                continue
            assert filing["filed"] <= day
            if (growth := growth_correction(row, baseline, filing, fact_map.get(row["issuerId"], {}), revision_limit)) is not None:
                evidence[sid] = growth
        peer_shift = median(e["difference"] for e in evidence.values()) if len(evidence) >= rules["minimumMatchedPeers"] else None
        rows = {}
        for row in prior["cohorts"][name]["rows"]:
            if not row["healthy"]:
                continue
            sid = row["securityId"]
            original = reference[sid]
            correction = evidence.get(sid)
            cap = economics["maxRelativeOperatingLogGrowth"]
            delta = change_in_relative_growth(original, correction, peer_growth, peer_shift, cap)
            active = DURABLE["limit"](original["opGrowth"] - peer_growth, cap)
            terminal_multiple = original["multiple"] * (peer_multiple / original["multiple"]) ** economics["medianMultipleLogWeight"]
            forecasts = {}
            for horizon, point in row["forecasts"].items():
                years = int(horizon)
                duration = DURABLE["decay_sum"](economics["operatingGrowthHalfLifeYears"], years)
                expected = original["eps"] * 1.1 ** years * math.exp(active * duration) * terminal_multiple
                assert math.isclose(point[GARP], expected, rel_tol=1e-11), (name, sid, horizon)
                assert math.isclose(point[CAPPED], ENTERPRISE["capped"](row, point, point[GARP], cap_rule), rel_tol=1e-11)
                revised = point[GARP] * math.exp(delta * duration)
                forecasts[horizon] = {**point, GROWTH: revised, CANDIDATE: ENTERPRISE["capped"](row, point, revised, cap_rule)}
            rows[sid] = row | {"forecasts": forecasts, "trailingGrowthEvidence": correction,
                               "relativeLogGrowthAdjustment": delta}
        cohorts[name] = {"formation": day, "terminal": book["terminal"], "sourceForecastSha256": files["forecast.json"],
                         "verifiedPeers": len(evidence), "medianPeerGrowthCorrection": peer_shift, "rows": rows}
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "healthForecastSha256": recovery["objects"]["forecasts.json"],
            "cohorts": cohorts}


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
    results = {}
    for h, dates in windows.items():
        matched = {day: [row for row in rows if row["trailingGrowthEvidence"]] for day, rows in dates.items()}
        results[h] = {"priceAndCalls": STYLE["report_methods"](dates, METHODS, rate, discount, h),
                      "withTrailingEvidence": STYLE["report_methods"](matched, METHODS, rate, discount, h),
                      "sameSize": RANKING["compare"](dates, METHODS, h, rate, discount, rank)}
    five_year = results[5]["priceAndCalls"]
    error, without_largest = five_year["error"], five_year["withoutLargestEachDate"]
    hits = results[5]["sameSize"]["methods"]
    advance = (all(error[CANDIDATE][metric] < error[CAPPED][metric] for metric in ("maePp", "rmsePp"))
               and without_largest[CANDIDATE]["maePp"] < without_largest[CAPPED]["maePp"]
               and hits[CANDIDATE]["hits"] >= hits[CAPPED]["hits"])
    return {"forecastSha256": digest, "development": results, "advanceCandidate": advance}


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
