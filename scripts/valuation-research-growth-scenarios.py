"""Test expected values from symmetric operating growth scenarios."""

import argparse
from datetime import date, datetime, timedelta
import json
import math
from pathlib import Path
import runpy
from statistics import fmean, median

HERE = Path(__file__).resolve().parent
TRIAL = runpy.run_path(str(HERE / "valuation-research-trailing-multiple.py"))
READ, HASH, RESEARCH, pinned, RECOVERY, ENTERPRISE, DURABLE, STYLE, RANKING = (
    TRIAL[key] for key in ("READ", "HASH", "RESEARCH", "pinned", "RECOVERY", "ENTERPRISE", "DURABLE", "STYLE", "RANKING")
)
REGISTER = RESEARCH / "fair-value-growth-scenarios-registration.json"
RECEIPT = RESEARCH / "fair-value-growth-scenarios-receipt.json"
CAPPED, GARP = TRIAL["CAPPED"], TRIAL["GARP"]
CANDIDATE, UNIFORM = "issuerGrowthScenarios", "peerGrowthScenarios"
METHODS = (CAPPED, CANDIDATE, UNIFORM, GARP, "upsideProtected", "fixed8", "fixed10")


def plan():
    rules = READ(REGISTER)
    return rules, {name: pinned(RESEARCH / name, digest) for name, digest in rules["inputs"].items()}


def sales_spread(facts, day):
    history = ENTERPRISE["ECON"]["annual_history"](facts, day, 3, verified_debt=True)
    return sales_spread_from_history(history, day)


def sales_spread_from_history(history, day):
    if len(history) != 3 or any(row.get("sales", 0) <= 0 for row in history):
        return None
    assert all(row["filed"] < day for row in history)
    periods = [(date.fromisoformat(row["start"]), date.fromisoformat(row["end"])) for row in history]
    if any(newer[0] - older[1] != timedelta(days=1) for newer, older in zip(periods, periods[1:])):
        return None
    daily_sales = [row["sales"] / ((end - start).days + 1) for row, (start, end) in zip(history, periods, strict=True)]
    growth = [math.log(newer / older) for newer, older in zip(daily_sales, daily_sales[1:])]
    return {"annualSalesLogGrowth": growth, "halfSpread": abs(growth[0] - growth[1]) / 2,
            "accessions": [row["accession"] for row in history]}


def scenario_price(row, point, spread, duration, cap_rule):
    return (ENTERPRISE["capped"](row, point, point[GARP] * math.cosh(spread * duration), cap_rule)
            if spread else point[CAPPED])


def formation_earnings(formations, name, spec, audit):
    files, day = spec["files"], spec["formation"]
    book = pinned(formations / name / "forecast.json", files["forecast.json"])
    financials = pinned(formations / name / "financials.json", files["financials.json"])
    formation_record = pinned(RESEARCH / f"fair-value-broad-{name}-registration.json", book["registrationSha256"])
    _, originals = RECOVERY["recalculate_split_formation"](financials, day, book["rows"], audit, formation_record)
    reference = {sid: basis for sid, row in originals.items() if row.get("forecasts")
                 and (basis := DURABLE["operating_basis"](row)) is not None}
    return book, originals, reference


def freeze(formations, facts_root, recovery_path):
    rules, inputs = plan()
    sample = inputs["fair-value-operating-acceleration-registration.json"]
    recovery = inputs["fair-value-recover-balance-receipt.json"]
    baseline = pinned(recovery_path, recovery["objects"]["forecasts.json"])
    assert baseline["registrationSha256"] == recovery["registrationSha256"]
    audit = inputs["fair-value-formation-coverage-audit.json"]
    facts = ENTERPRISE["source_facts"](facts_root, inputs["fair-value-enterprise-multiple-registration.json"])
    economics = inputs["fair-value-business-economics-registration.json"]
    cap_rule = inputs["fair-value-capped-transfer-registration.json"]["candidates"][CAPPED]
    cap = economics["maxRelativeOperatingLogGrowth"]
    cohorts = {}
    for name, spec in sample["cohorts"].items():
        files, day = spec["files"], spec["formation"]
        book, originals, reference = formation_earnings(formations, name, spec, audit)
        peer_growth = median(basis["opGrowth"] for basis in reference.values())
        peer_multiple = median(basis["multiple"] for basis in reference.values())
        fact_map = facts.get(name, facts["base"])
        evidence = {sid: item for sid in reference
                    if (item := sales_spread(fact_map.get(originals[sid]["issuerId"], {}), day)) is not None}
        peer_spread = median(item["halfSpread"] for item in evidence.values()) if len(evidence) >= rules["minimumComparablePeers"] else None
        rows = {}
        for row in baseline["cohorts"][name]["rows"]:
            if not row["healthy"]:
                continue
            sid = row["securityId"]
            original = reference[sid]
            active = DURABLE["limit"](original["opGrowth"] - peer_growth, cap)
            headroom = cap - abs(active)
            item = evidence.get(sid)
            spreads = dict.fromkeys((CANDIDATE, UNIFORM), 0.0)
            if item is not None and peer_spread is not None:
                spreads = {CANDIDATE: min(item["halfSpread"], headroom), UNIFORM: min(peer_spread, headroom)}
            multiple = original["multiple"] * (peer_multiple / original["multiple"]) ** economics["medianMultipleLogWeight"]
            forecasts = {}
            for horizon, point in row["forecasts"].items():
                years = int(horizon)
                duration = DURABLE["decay_sum"](economics["operatingGrowthHalfLifeYears"], years)
                price = original["eps"] * 1.10 ** years * math.exp(active * duration) * multiple
                assert math.isclose(price, point[GARP], rel_tol=1e-11), (name, sid, horizon)
                assert math.isclose(point[CAPPED], ENTERPRISE["capped"](row, point, point[GARP], cap_rule), rel_tol=1e-11)
                forecasts[horizon] = point | {
                    method: scenario_price(row, point, spread, duration, cap_rule) for method, spread in spreads.items()
                }
            rows[sid] = row | {"forecasts": forecasts, "salesScenarioEvidence": item, "appliedSpreads": spreads}
        cohorts[name] = {"formation": day, "terminal": book["terminal"], "sourceForecastSha256": files["forecast.json"],
                         "comparablePeers": len(evidence), "peerHalfSpread": peer_spread, "rows": rows}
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
    for horizon, dates in windows.items():
        adjusted = [row for rows in dates.values() for row in rows if row["forecasts"][CANDIDATE] != row["forecasts"][CAPPED]]
        coverage = {"changedForecasts": len(adjusted), "changedMatchedForecasts": sum(row["observed"] is not None for row in adjusted),
                    "meanPositivePriceAdjustmentPp": fmean(100 * (row["forecasts"][CANDIDATE] - row["forecasts"][CAPPED]) / row["price"]
                                                          for row in adjusted) if adjusted else 0}
        results[horizon] = {"priceAndCalls": STYLE["report_methods"](dates, METHODS, rate, discount, horizon), "coverage": coverage,
                            "sameSize": RANKING["compare"](dates, METHODS, horizon, rate, discount, rank)}
    five_year = results[5]["priceAndCalls"]
    error, without_largest = five_year["error"], five_year["withoutLargestEachDate"]
    hits = results[5]["sameSize"]["methods"]
    advance = (all(error[CANDIDATE][metric] < error[CAPPED][metric] for metric in ("maePp", "rmsePp"))
               and error[CANDIDATE]["maePp"] < error[UNIFORM]["maePp"]
               and without_largest[CANDIDATE]["maePp"] < without_largest[CAPPED]["maePp"]
               and hits[CANDIDATE]["hits"] >= hits[CAPPED]["hits"])
    return {"forecastSha256": digest, "development": results, "advanceCandidate": advance}


def checked_recovered_alternatives(path, recovered, reg, freeze_receipt, horizon, *, registration, receipt, methods):
    rules, views, inputs = recovered
    forward = receipt["forward"]
    close = datetime.fromisoformat(reg["terminalCloseUtc"])
    assert receipt["advanceCandidate"] and horizon == reg["scoreHorizon"]
    assert datetime.fromisoformat(receipt["frozenAtUtc"]) <= datetime.fromisoformat(forward["registeredAtUtc"]) < close
    assert inputs["registrationSha256"] == forward["recoveredBalanceRegistrationSha256"]
    digest = receipt["objects"]["forecasts.json"]
    book = pinned(path, digest)
    assert book["registrationSha256"] == receipt["registrationSha256"] == HASH(registration.read_bytes())
    assert book["healthForecastSha256"] == inputs["forecastSha256"]
    cohort = book["cohorts"][rules["cohorts"][reg["formation"]]["cohort"]]
    assert (cohort["formation"], cohort["terminal"]) == (reg["formation"], reg["terminal"])
    assert cohort["sourceForecastSha256"] == freeze_receipt["objects"]["forecast.json"]
    original = {row["securityId"]: row for row in views["recoveredHealth"]}
    assert original.keys() == cohort["rows"].keys()
    projected = []
    key = str(horizon)
    for sid, row in cohort["rows"].items():
        base = original[sid]
        assert all(row[field] == base[field] for field in ("issuerId", "price", "weight", "previouslyHealthy"))
        point = row["forecasts"][key]
        assert all(point[method] == estimate for method, estimate in base["forecasts"][key].items())
        assert all(math.isfinite(point[method]) and point[method] > 0 for method in methods)
        projected.append(row)
    return rules | {"methods": methods}, {"recoveredHealth": projected}, inputs


def checked_forward(path, recovered, reg, freeze_receipt, horizon):
    receipt = READ(RECEIPT)
    merged, views, inputs = checked_recovered_alternatives(path, recovered, reg, freeze_receipt, horizon,
                                                          registration=REGISTER, receipt=receipt, methods=METHODS)
    projected = views["recoveredHealth"]
    key = str(horizon)
    for row in projected:
        point = row["forecasts"][key]
        assert all(point[method] >= point[CAPPED] for method in (CANDIDATE, UNIFORM))
    summary = inputs | {
        "growthScenarioRegistrationSha256": receipt["registrationSha256"],
        "growthScenarioForecastSha256": receipt["objects"]["forecasts.json"],
        "eligibleCompanies": len(projected),
        "changedForecasts": sum(row["forecasts"][key][CANDIDATE] != row["forecasts"][key][CAPPED] for row in projected),
    }
    return merged, views, summary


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
