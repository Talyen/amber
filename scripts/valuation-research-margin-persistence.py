"""Replace recent margin growth with evidence of a persistent margin trend."""

import argparse
from datetime import date, timedelta
import json
import math
from pathlib import Path
import runpy
from statistics import median

HERE = Path(__file__).resolve().parent
BASE = runpy.run_path(str(HERE / "valuation-research-growth-scenarios.py"))
READ, HASH, RESEARCH, pinned, ENTERPRISE, DURABLE, STYLE, RANKING = (
    BASE[key] for key in ("READ", "HASH", "RESEARCH", "pinned", "ENTERPRISE", "DURABLE", "STYLE", "RANKING")
)
REGISTER = RESEARCH / "fair-value-margin-persistence-registration.json"
RECEIPT = RESEARCH / "fair-value-margin-persistence-receipt.json"
CAPPED, GARP = BASE["CAPPED"], BASE["GARP"]
PERSISTENT, FLAT = "persistentMarginCapped", "flatMarginCapped"


def plan(registration=REGISTER):
    rules = READ(registration)
    return rules, {name: pinned(RESEARCH / name, digest) for name, digest in rules["inputs"].items()}


def comparable_annual_periods(facts, day):
    history = ENTERPRISE["ECON"]["annual_history"](facts, day, 3, verified_debt=True)
    return comparable_history_periods(history, day)


def comparable_history_periods(history, day):
    if len(history) != 3 or any(not 0 < row.get("op", 0) <= row.get("gross", 0) <= row.get("sales", 0) for row in history):
        return None
    assert all(row["filed"] < day for row in history)
    dates = [(date.fromisoformat(row["start"]), date.fromisoformat(row["end"])) for row in history]
    if any(newer[0] - older[1] != timedelta(days=1) for newer, older in zip(dates, dates[1:])):
        return None
    return history, dates


def annual_margin_trend(facts, day, _rules):
    periods = comparable_annual_periods(facts, day)
    if periods is None:
        return None
    return margin_trend_from_periods(*periods)


def margin_trend_from_periods(history, dates):
    sales = [row["sales"] / ((end - start).days + 1) for row, (start, end) in zip(history, dates, strict=True)]
    operating_margin = [row["op"] / row["sales"] for row in history]
    gross_margin = [row["gross"] / row["sales"] for row in history]
    operating_changes = [math.log(newer / older) for newer, older in zip(operating_margin, operating_margin[1:])]
    gross_changes = [math.log(newer / older) for newer, older in zip(gross_margin, gross_margin[1:])]
    changes = operating_changes + gross_changes
    supported = sales[0] > sales[1] > sales[2] and (min(changes) > 0 or max(changes) < 0)
    return {"annualOperatingMarginLogChanges": operating_changes, "annualGrossMarginLogChanges": gross_changes,
            "trend": median(operating_changes) if supported else 0.0,
            "annualAccessions": [row["accession"] for row in history]}


def persistent_margin_change(historical, _sales_change, _current_margin):
    return historical["trend"]


def corrections(row, original, historical, candidate, projected_margin_change):
    current, prior = (row["facts"][period] for period in ("current", "prior"))
    current_margin = current["operatingIncome"] / current["revenue"]
    margin = math.log(current_margin / (prior["operatingIncome"] / prior["revenue"]))
    sales = math.log((current["revenue"] / current["days"]) / (prior["revenue"] / prior["days"]))
    assert math.isclose(original["opGrowth"], sales + margin - row["shareEvidence"]["logShareGrowth"], abs_tol=1e-12)
    change = projected_margin_change(historical, sales, current_margin)
    return None if change is None else {candidate: change - margin, FLAT: -margin}


def relative_adjustment(relative, correction, peer_correction, cap):
    limit = DURABLE["limit"]
    return limit(relative + correction - peer_correction, cap) - limit(relative, cap)


def adjusted_price(row, point, adjustment, duration, cap_rule):
    return (ENTERPRISE["capped"](row, point, point[GARP] * math.exp(adjustment * duration), cap_rule)
            if adjustment else point[CAPPED])


def freeze(formations, facts_root, recovery_path, *, registration=REGISTER, candidate=PERSISTENT,
           annual_evidence=annual_margin_trend, projected_margin_change=persistent_margin_change):
    rules, inputs = plan(registration)
    sample = inputs["fair-value-operating-acceleration-registration.json"]
    recovery = inputs["fair-value-recover-balance-receipt.json"]
    baseline = pinned(recovery_path, recovery["objects"]["forecasts.json"])
    assert baseline["registrationSha256"] == recovery["registrationSha256"]
    audit = inputs["fair-value-formation-coverage-audit.json"]
    facts = ENTERPRISE["source_facts"](facts_root, inputs["fair-value-enterprise-multiple-registration.json"])
    economics = inputs["fair-value-business-economics-registration.json"]
    cap_rule = inputs["fair-value-capped-transfer-registration.json"]["candidates"][CAPPED]
    limit = economics["maxRelativeOperatingLogGrowth"]
    cohorts = {}
    for name, spec in sample["cohorts"].items():
        files, day = spec["files"], spec["formation"]
        book, originals, reference = BASE["formation_earnings"](formations, name, spec, audit)
        peer_growth = median(row["opGrowth"] for row in reference.values())
        peer_multiple = median(row["multiple"] for row in reference.values())
        fact_map = facts.get(name, facts["base"])
        evidence = {sid: data for sid in reference
                    if (data := annual_evidence(fact_map.get(originals[sid]["issuerId"], {}), day, rules)) is not None}
        adjustments = {sid: adjust for sid, data in evidence.items()
                       if (adjust := corrections(originals[sid], reference[sid], data, candidate, projected_margin_change)) is not None}
        center = {method: median(item[method] for item in adjustments.values()) for method in (candidate, FLAT)
                  } if len(adjustments) >= rules["minimumMatchedPeers"] else {}
        rows = {}
        for row in baseline["cohorts"][name]["rows"]:
            if not row["healthy"]:
                continue
            sid = row["securityId"]
            data = reference[sid]
            relative = data["opGrowth"] - peer_growth
            active = DURABLE["limit"](relative, limit)
            delta = {method: relative_adjustment(relative, value, center[method], limit)
                     for method, value in adjustments[sid].items()} if sid in adjustments and center else {}
            multiple = data["multiple"] * (peer_multiple / data["multiple"]) ** economics["medianMultipleLogWeight"]
            forecasts = {}
            for horizon, point in row["forecasts"].items():
                years = int(horizon)
                duration = DURABLE["decay_sum"](economics["operatingGrowthHalfLifeYears"], years)
                expected = data["eps"] * (1 + economics["marketPriceGrowth"]) ** years * math.exp(active * duration) * multiple
                assert math.isclose(expected, point[GARP], rel_tol=1e-11), (name, sid, horizon)
                assert math.isclose(point[CAPPED], ENTERPRISE["capped"](row, point, point[GARP], cap_rule), rel_tol=1e-11)
                estimates = {method: adjusted_price(row, point, delta.get(method, 0), duration, cap_rule)
                             for method in (candidate, FLAT)}
                forecasts[horizon] = point | estimates
            rows[sid] = row | {"forecasts": forecasts, "marginTrendEvidence": evidence.get(sid) if sid in adjustments else None,
                              "relativeGrowthAdjustments": delta}
        cohorts[name] = {"formation": day, "terminal": book["terminal"], "sourceForecastSha256": files["forecast.json"],
                         "matchedPeers": len(adjustments), "medianPeerMarginCorrection": center, "rows": rows}
    return {"registrationSha256": HASH(registration.read_bytes()), "healthForecastSha256": recovery["objects"]["forecasts.json"],
            "cohorts": cohorts}


def score(forecast, development, *, registration=REGISTER, receipt_path=RECEIPT, candidate=PERSISTENT):
    _, inputs = plan(registration)
    receipt = READ(receipt_path)
    digest = receipt["objects"]["forecasts.json"]
    book = pinned(forecast, digest)
    assert book["registrationSha256"] == receipt["registrationSha256"] == HASH(registration.read_bytes())
    sample = inputs["fair-value-operating-acceleration-registration.json"]
    calls = pinned(RESEARCH / "fair-value-undervaluation-registration.json", sample["decisionRulesSha256"])
    rank = pinned(RESEARCH / "fair-value-shortlist-ranking-registration.json", sample["shortlistRulesSha256"])
    rate, discount = calls["benchmarkRates"][0], calls["minimumDiscount"]
    windows = BASE["TRIAL"]["development_windows"](book, sample, development)
    attribution = runpy.run_path(str(HERE / "valuation-research-company-error-attribution.py"))
    methods = (CAPPED, candidate, FLAT, GARP, "upsideProtected", "fixed8", "fixed10")
    results = {}
    for horizon, dates in windows.items():
        paired = [[row for row in rows if row["observed"] is not None] for rows in dates.values()]
        matched = [row for rows in paired for row in rows]
        coverage = {"matchedWithComparableMargins": sum(row["marginTrendEvidence"] is not None for row in matched),
                    "matchedChangedForecasts": sum(row["forecasts"][candidate] != row["forecasts"][CAPPED] for row in matched)}
        if candidate == PERSISTENT:
            coverage["matchedWithPersistentTrend"] = sum(bool((row["marginTrendEvidence"] or {}).get("trend")) for row in matched)
        results[horizon] = {"priceAndCalls": STYLE["report_methods"](dates, methods, rate, discount, horizon), "coverage": coverage,
                            "descriptiveCenteredPriceError": attribution["pool"](
                                [attribution["moments"](rows, methods) for rows in paired if len(rows) >= 2], methods),
                            "sameSize": RANKING["compare"](dates, methods, horizon, rate, discount, rank)}
    five = results[5]["priceAndCalls"]
    error, without_largest = five["error"], five["withoutLargestEachDate"]
    hits = results[5]["sameSize"]["methods"]
    advance = (all(error[candidate][metric] < error[control][metric] for metric in ("maePp", "rmsePp")
                   for control in (CAPPED, FLAT))
               and without_largest[candidate]["maePp"] < without_largest[CAPPED]["maePp"]
               and hits[candidate]["hits"] >= hits[CAPPED]["hits"])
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
