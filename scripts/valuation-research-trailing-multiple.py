"""Test a trailing-year valuation multiple on the wider company roster."""

import argparse
from datetime import date
import json
import math
from pathlib import Path
import runpy
from statistics import fmean, median

SCRIPTS = Path(__file__).resolve().parent
RECOVERY = runpy.run_path(str(SCRIPTS / "valuation-research-recover-balance.py"))
ENTERPRISE = runpy.run_path(str(SCRIPTS / "valuation-research-enterprise-multiple.py"))
TRAILING = runpy.run_path(str(SCRIPTS / "valuation-research-trailing-earnings.py"))
READ, HASH, RESEARCH, pinned = (RECOVERY[key] for key in ("READ", "HASH", "RESEARCH", "pinned"))
BROAD = RECOVERY["BROAD"]
STYLE, RANKING, DURABLE = (ENTERPRISE[key] for key in ("STYLE", "RANKING", "DURABLE"))
REGISTER = RESEARCH / "fair-value-trailing-multiple-registration.json"
RECEIPT = RESEARCH / "fair-value-trailing-multiple-receipt.json"
CAPPED, GARP = ENTERPRISE["CAPPED"], ENTERPRISE["GARP"]
TRAILING_GROWTH, CANDIDATE = "trailingMultipleGrowth", "trailingMultipleCapped"
METHODS = (CAPPED, CANDIDATE, GARP, TRAILING_GROWTH, "upsideProtected", "fixed10")


def plan():
    rules = READ(REGISTER)
    return rules, {name: pinned(RESEARCH / name, digest) for name, digest in rules["inputs"].items()}


def filing_periods(row, filing, facts):
    month = BROAD["sec_month"]
    operating = facts.get("OperatingIncomeLoss", {}).get("units", {}).get("USD", [])
    accession = filing["accession"]
    assert accession == row["basis"]["accession"]
    periods = ("current", "prior")
    comparable = {}
    for when, fiscal in zip(periods, row["basis"]["fiscalMonths"], strict=True):
        target = row["facts"][when]
        spans = {(item["start"], item["end"]) for item in operating
                 if item["accn"] == accession and item["form"] == filing["form"] and item["filed"] == filing["filed"]
                 and item.get("start") and item["val"] == target["operatingIncome"]
                 and month(date.fromisoformat(item["end"])) == fiscal
                 and abs(TRAILING["span_days"](item["start"], item["end"]) - target["days"]) <= 17}
        if len(spans) != 1:
            return None
        start, end = next(iter(spans))
        comparable[when] = target | {"start": start, "end": end}
    return comparable


def trailing_periods(row, filing, facts, limit):
    periods = filing_periods(row, filing, facts)
    if periods is None:
        return None
    trailing, _ = TRAILING["comparable_annual_pair"](facts, periods, filing, limit)
    return trailing


def relative_multiple(row, original, filing, facts, limit):
    trailing = trailing_periods(row, filing, facts, limit)
    if trailing is None:
        return None
    earnings = fmean(trailing["facts"][when]["operatingIncome"] * 365.2425 /
                     trailing["facts"][when]["days"] / row["shareEvidence"][when] for when in ("current", "prior"))
    if earnings <= 0:
        return None
    return {"trailingMultiple": row["price"] / earnings, "originalMultiple": original["multiple"],
            "ratio": original["eps"] / earnings, "evidence": trailing["evidence"]}


def freeze(formations, facts_root, recovery_path):
    rules, inputs = plan()
    sample = inputs["fair-value-operating-acceleration-registration.json"]
    recovery = inputs["fair-value-recover-balance-receipt.json"]
    health = pinned(recovery_path, recovery["objects"]["forecasts.json"])
    assert health["registrationSha256"] == recovery["registrationSha256"]
    coverage_audit = inputs["fair-value-formation-coverage-audit.json"]
    company_facts = ENTERPRISE["source_facts"](facts_root, inputs["fair-value-enterprise-multiple-registration.json"])
    cap_rule = inputs["fair-value-capped-transfer-registration.json"]["candidates"][CAPPED]
    convergence = inputs["fair-value-business-economics-registration.json"]["medianMultipleLogWeight"]
    limit = inputs["fair-value-trailing-earnings-registration.json"]["maximumComparableRelativeRevision"]
    cohorts = {}
    for name, spec in sample["cohorts"].items():
        files, day = spec["files"], spec["formation"]
        book = pinned(formations / name / "forecast.json", files["forecast.json"])
        financials = pinned(formations / name / "financials.json", files["financials.json"])
        registration = RESEARCH / f"fair-value-broad-{name}-registration.json"
        config = pinned(registration, book["registrationSha256"])
        prepared, originals = RECOVERY["recalculate_split_formation"](financials, day, book["rows"], coverage_audit, config)
        facts_by_id = company_facts.get(name, company_facts["base"])
        anchors = {}
        for sid, row in originals.items():
            if row.get("forecasts") and row["forecasts"]["5"][GARP] is not None:
                base = DURABLE["operating_basis"](row)
                assert base
                filing = prepared[sid]["filing"]
                assert filing["filed"] <= day
                if (entry := relative_multiple(row, base, filing, facts_by_id.get(row["issuerId"], {}), limit)) is not None:
                    anchors[sid] = entry
        adjusted = median(anchor["ratio"] for anchor in anchors.values()) if len(anchors) >= rules["minimumMatchedPeers"] else None
        rows = {}
        for row in health["cohorts"][name]["rows"]:
            if not row["healthy"]:
                continue
            sid = row["securityId"]
            anchor = anchors.get(sid)
            factor = (adjusted / anchor["ratio"]) ** convergence if adjusted and anchor else 1
            forecasts = {}
            for horizon, point in row["forecasts"].items():
                revised = point[GARP] * factor
                forecasts[horizon] = {**point, TRAILING_GROWTH: revised,
                                      CANDIDATE: ENTERPRISE["capped"](row, point, revised, cap_rule)}
                assert math.isclose(point[CAPPED], ENTERPRISE["capped"](row, point, point[GARP], cap_rule), rel_tol=1e-12)
            rows[sid] = row | {"forecasts": forecasts, "ratioEvidence": anchor, "growthPriceFactor": factor}
        cohorts[name] = {"formation": day, "terminal": book["terminal"], "sourceForecastSha256": files["forecast.json"],
                         "verifiedPeers": len(anchors), "medianPeerRatio": adjusted, "rows": rows}
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "healthForecastSha256": recovery["objects"]["forecasts.json"],
            "cohorts": cohorts}


def development_windows(book, sample, development):
    windows = {}
    for name, cohort in book["cohorts"].items():
        spec = sample["cohorts"][name].get("development")
        if spec is None:
            continue
        folder = development / name
        outcome = pinned(folder / "outcome.json", spec["files"]["outcome.json"])
        assert (outcome.get("forecastSha256") or outcome["originalForecastSha256"]) == cohort["sourceForecastSha256"]
        day, terminal, horizon = outcome["formation"], outcome["terminal"], outcome["horizon"]
        assert day == cohort["formation"] and horizon == spec["horizon"]
        index = folder / "sp500.csv"
        assert HASH(index.read_bytes()) == spec["files"]["sp500.csv"]
        levels = BROAD["V"]["market_closes"](index)
        marks = {row["securityId"]: row for row in outcome["cases"]}
        rows = []
        for sid, row in cohort["rows"].items():
            mark = marks[sid]
            actual = mark["observedPrice"]
            assert actual is None or abs(mark["impliedFormationClose"] / row["price"] - 1) <= 0.015
            rows.append(row | {"name": mark["ticker"] or sid, "forecasts": row["forecasts"][str(horizon)],
                               "observed": actual, "indexRatio": levels[terminal] / levels[day]})
        windows.setdefault(horizon, {})[day] = rows
    return windows


def score(forecast, development):
    _, inputs = plan()
    receipt = READ(RECEIPT)
    digest = receipt["forecastSha256"]
    book = pinned(forecast, digest)
    assert book["registrationSha256"] == receipt["registrationSha256"] == HASH(REGISTER.read_bytes())
    sample = inputs["fair-value-operating-acceleration-registration.json"]
    calls = pinned(RESEARCH / "fair-value-undervaluation-registration.json", sample["decisionRulesSha256"])
    rank = pinned(RESEARCH / "fair-value-shortlist-ranking-registration.json", sample["shortlistRulesSha256"])
    rate, discount = calls["benchmarkRates"][0], calls["minimumDiscount"]
    windows = development_windows(book, sample, development)
    coverage = {}
    for name, cohort in book["cohorts"].items():
        if "development" not in sample["cohorts"][name]:
            continue
        day = cohort["formation"]
        rows = list(cohort["rows"].values())
        qualified = [row for row in rows if row["ratioEvidence"] and cohort["medianPeerRatio"] is not None]
        coverage[day] = {"eligible": len(rows), "withTrailingEvidence": len(qualified),
                         "capitalShare": sum(row["weight"] for row in qualified) / sum(row["weight"] for row in rows)}
    results = {h: {"priceAndCalls": STYLE["report_methods"](rows, METHODS, rate, discount, h),
                   "sameSize": RANKING["compare"](rows, METHODS, h, rate, discount, rank)}
               for h, rows in windows.items()}
    prices = results[5]["priceAndCalls"]
    hits = results[5]["sameSize"]["methods"]
    error, sensitivity = prices["error"], prices["withoutLargestEachDate"]
    advance = all(error[CANDIDATE][metric] < error[CAPPED][metric] for metric in ("maePp", "rmsePp")) and (
        sensitivity[CANDIDATE]["maePp"] < sensitivity[CAPPED]["maePp"] and hits[CANDIDATE]["hits"] >= hits[CAPPED]["hits"])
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
