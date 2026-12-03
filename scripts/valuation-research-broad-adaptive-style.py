"""Replay the frozen operating valuation styles on three broad mature cohorts."""

import argparse
from collections import Counter
import gzip
import json
import math
from pathlib import Path
import runpy
from statistics import fmean


HERE = Path(__file__).resolve().parent
CURRENT = runpy.run_path(str(HERE / "valuation-research-current-stock-screen.py"))
ENGINE = runpy.run_path(str(HERE / "valuation-research-operating-model-comparison.py"))
RANGES, RESEARCH, READ, HASH = (ENGINE[key] for key in ("RANGES", "RESEARCH", "READ", "HASH"))
ECONOMICS = CURRENT["ECONOMICS"]
REGISTRATION = RESEARCH / "fair-value-broad-adaptive-style-registration.json"
RECEIPT = RESEARCH / "fair-value-broad-adaptive-style-receipt.json"


def registered_rules(audit):
    for name, digest in audit["modelRules"].items():
        assert HASH((RESEARCH / name).read_bytes()) == digest, name
    return READ(ECONOMICS["REGISTER"])


def read_facts(sources, source_files, *, tags=None):
    fact_data = {}
    for name, digest in source_files.items():
        raw = (sources / name).read_bytes()
        assert HASH(raw) == digest, name
        issuer = json.loads(gzip.decompress(raw))
        cik = str(issuer["cik"]).zfill(10)
        assert name == f"{cik}.json.gz"
        facts = issuer["facts"]["us-gaap"]
        fact_data[cik] = facts if tags is None else {tag: facts[tag] for tag in tags if tag in facts}
    return fact_data


def operating_valuation_book(base, preparation, fact_data, pars):
    day = base["formation"]
    rows = [r for r in base["rows"] if "forecasts" in r]
    assert all(r["shareEvidence"] and r["facts"] for r in rows)
    starting = {r["issuerId"]: r for r in preparation["inputRows"][day]}
    originals = {r["issuerId"]: r | {"filing": starting[r["issuerId"]]["filing"]} for r in rows}
    assert len(originals) == len(rows)
    assert all(fund["filing"]["filed"] <= day for fund in originals.values())
    cash_rows = CURRENT["normalized_cash"](day, rows, originals, fact_data)
    estimates = ECONOMICS["forecast_formation"](day, rows, originals, cash_rows, fact_data, pars, verified_debt=True)
    return estimates, originals


def formation_styles(base, preparation, fact_data, pars):
    day = base["formation"]
    estimates, originals = operating_valuation_book(base, preparation, fact_data, pars)
    data = {}
    for row in estimates["rows"]:
        if not row["eligible"]:
            continue
        assert row["shareEvidence"]
        sid, issuer = row["securityId"], row["issuerId"]
        original = originals[issuer]["forecasts"]
        assert all(math.isclose(price["growthAtReasonablePrice"], original[h]["growthAtReasonablePrice"], rel_tol=1e-12)
                   for h, price in row["forecasts"].items()), (day, sid)
        annual = row["annualRecords"]
        data[sid] = {field: row[field] for field in ("issuerId", "price", "weight", "adaptiveRoute", "forecasts")}
        data[sid].update({"blendInputs": row["blendCount"],
                          "annualFilings": [record["accession"] for record in annual],
                          "moatScore": (row["operatingEconomics"] or {}).get("moatScore")})
    assert set(data) == {row["securityId"] for row in originals.values() if row["eligible"]}
    return data, set(originals)


def frozen_styles(roots, sources):
    audit = READ(REGISTRATION)
    pars = registered_rules(audit)
    fact_data = read_facts(sources, audit["sourceFiles"])
    target = {}
    used_issuers = set()
    for name, cohort in audit["cohorts"].items():
        path = roots / name
        base = RANGES["verified"](path / "forecast.json", cohort["files"]["forecast.json"])
        preparation = RANGES["verified"](path / "financials.json", cohort["files"]["financials.json"])
        assert base["inputSha256"] == cohort["files"]["financials.json"]
        assert base["formation"] == cohort["formation"]
        data, issuers = formation_styles(base, preparation, fact_data, pars)
        used_issuers.update(issuers)
        target[name] = {"formation": cohort["formation"], "forecastSha256": cohort["files"]["forecast.json"], "rows": data}
    assert used_issuers == fact_data.keys()
    return {"registrationSha256": HASH(REGISTRATION.read_bytes()), "cohorts": target}


def join_outcomes(roots, freeze, rules):
    joined = {}
    for name, cohort in freeze["cohorts"].items():
        files = rules["cohorts"][name]["files"]
        root = roots / name
        outcome = RANGES["verified"](root / "outcome.json", files["outcome.json"])
        assert outcome["horizon"] == 5 and outcome["formation"] == cohort["formation"]
        assert (outcome.get("forecastSha256") or outcome["originalForecastSha256"]) == cohort["forecastSha256"]
        index_file = root / "sp500.csv"
        assert HASH(index_file.read_bytes()) == files["sp500.csv"]
        index = RANGES["BROAD"]["V"]["market_closes"](index_file)
        ratio = index[outcome["terminal"]] / index[outcome["formation"]]
        cases = {case["securityId"]: case for case in outcome["cases"] if case["healthy"]}
        assert cohort["rows"].keys() == cases.keys()
        joined[name] = [
            {**row, "name": cases[sid]["ticker"] or sid, "forecasts": row["forecasts"]["5"],
             "observed": cases[sid]["observedPrice"], "indexRatio": ratio}
            for sid, row in cohort["rows"].items()
        ]
    return joined


def report_methods(cohorts, methods, rate, discount, horizon=5):
    common = {name: [row for row in rows if all(row["forecasts"][m] is not None for m in methods)]
              for name, rows in cohorts.items()}
    matched = {name: [r for r in rows if r["observed"] is not None] for name, rows in common.items()}
    per_date = {name: ENGINE["losses"](rows, methods) for name, rows in matched.items() if rows}
    total = {name: sum(row["weight"] for row in rows) for name, rows in cohorts.items()}
    leave_largest_out = {}
    for name, rows in matched.items():
        if len(rows) < 2:
            continue
        largest = max(rows, key=lambda row: row["weight"])
        leave_largest_out[name] = ENGINE["losses"]([row for row in rows if row is not largest], methods)
    calls = ENGINE["capital_weighted_calls"](list(common.values()), methods, horizon, rate, discount)
    paired_loss = {}
    for method in methods:
        if method == "equalBlendCappedAt40Pct":
            continue
        limits = [ENGINE["date_loss_bounds"](
            {"paired": matched[k], "unresolved": [row for row in rows if row["observed"] is None]},
            method, "equalBlendCappedAt40Pct")["maePp"] for k, rows in common.items() if rows]
        if limits:
            paired_loss[method] = [fmean(pair[i] for pair in limits) for i in (0, 1)]
    return {"coverageByFormation": {name: {
        "eligible": len(cohorts[name]), "forecastable": len(common[name]), "matched": len(matched[name]),
        "matchedEligibleCapitalShare": sum(row["weight"] for row in matched[name]) / weight if weight else None,
    } for name, weight in total.items()},
        "error": ENGINE["pool"](list(per_date.values()), methods) if per_date else {},
        "withoutLargestEachDate": ENGINE["pool"](list(leave_largest_out.values()), methods) if leave_largest_out else {},
        "maeDifferenceVsCappedBounds": paired_loss, "capitalWeightedCalls": calls}


def score(roots, forecast_file):
    rules = READ(REGISTRATION)
    expected = READ(RECEIPT)
    freeze = RANGES["verified"](forecast_file, expected["objects"]["style-forecasts.json"])
    assert freeze["registrationSha256"] == HASH(REGISTRATION.read_bytes())
    calls = READ(ECONOMICS["CALLS"]["REGISTRATION"])
    rate, discount = calls["benchmarkRates"][0], calls["minimumDiscount"]
    windows = join_outcomes(roots, freeze, rules)
    cuts = {}
    for cap in rules["capitalizationCuts"]:
        groups = {name: [row for row in rows if row["weight"] >= cap] for name, rows in windows.items()}
        routes = {name: dict(Counter(row["adaptiveRoute"] for row in rows)) for name, rows in groups.items()}
        cuts[str(cap)] = {"routesByFormation": routes,
                          "primary": report_methods(groups, rules["primary"], rate, discount),
                          "styles": {name: report_methods(groups, rules["controlForStyleChecks"] + styles, rate, discount)
                                     for name, styles in rules["styleChecks"].items()}}
    return {"scope": rules["scope"], "formationDates": sorted(rows["formation"] for rows in freeze["cohorts"].values()),
            "horizon": 5, "forecastSha256": expected["objects"]["style-forecasts.json"], "capitalizationCuts": cuts}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    for mode, argument in (("freeze", "source"), ("score", "forecast")):
        child = modes.add_parser(mode)
        child.add_argument("cohorts", type=Path)
        child.add_argument(argument, type=Path)
    args = parser.parse_args()
    result = frozen_styles(args.cohorts, args.source) if args.mode == "freeze" else score(args.cohorts, args.forecast)
    print(json.dumps(result, indent=2, sort_keys=True, allow_nan=False))
