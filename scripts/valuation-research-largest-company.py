"""Score the biggest eligible companies, keeping the roster fixed before joining prices."""

import argparse
from datetime import datetime
import json
import math
from pathlib import Path
import runpy
from statistics import fmean


HERE = Path(__file__).resolve().parent
ENGINE = runpy.run_path(str(HERE / "valuation-research-operating-model-comparison.py"))
RANKING = runpy.run_path(str(HERE / "valuation-research-shortlist-ranking.py"))
READ, HASH, RESEARCH = (ENGINE[key] for key in ("READ", "HASH", "RESEARCH"))
VERIFIED = ENGINE["RANGES"]["verified"]
REGISTER = RESEARCH / "fair-value-largest-company-registration.json"
CAPPED, LEAD = "equalBlendCappedAt40Pct", "upsideProtected"


def plan():
    rules = READ(REGISTER)
    inputs = {name: VERIFIED(RESEARCH / name, digest) for name, digest in rules["inputs"].items()}
    return rules, inputs


def largest(rows, count):
    assert len({row["issuerId"] for row in rows}) == len(rows)
    return sorted(rows, key=lambda row: (-row["weight"], row["issuerId"]))[:count]


def context(inputs):
    benchmark = inputs["fair-value-undervaluation-registration.json"]
    return benchmark["benchmarkRates"][0], benchmark["minimumDiscount"], inputs["fair-value-shortlist-ranking-registration.json"]


def score_date(rows, methods):
    matched = [row for row in rows if row["observed"] is not None]
    unresolved = [row for row in rows if row["observed"] is None]
    window = {"paired": matched, "unresolved": unresolved}
    capital = sum(row["weight"] for row in rows)
    return {"eligible": len(rows), "matched": len(matched),
            "matchedCapitalShare": sum(row["weight"] for row in matched) / capital if capital else None,
            "metrics": ENGINE["losses"](matched, methods) if matched else {},
            "cappedMaeDifferenceBoundsPp": {method: ENGINE["date_loss_bounds"](window, CAPPED, method)["maePp"]
                                            for method in methods if method != CAPPED} if rows else {}}


def score_panel(windows, horizon, rules, inputs):
    methods = rules["methods"]
    rate, discount, ranking = context(inputs)
    formations = {day: score_date(rows, methods) for day, rows in windows.items()}
    matched = [period["metrics"] for period in formations.values() if period["matched"]]
    bounded = [period["cappedMaeDifferenceBoundsPp"] for period in formations.values() if period["eligible"]]
    return {"byFormation": formations, "metrics": ENGINE["pool"](matched, methods) if matched else {},
            "cappedMaeDifferenceBoundsPp": {method: [fmean(date[method][i] for date in bounded) for i in (0, 1)]
                                            for method in bounded[0]} if bounded else {},
            "sameSizeShortlist": RANKING["compare"](windows, methods, horizon, rate, discount, ranking)}


def leave_one_issuer_out(windows, methods):
    observations = {day: [row for row in rows if row["observed"] is not None] for day, rows in windows.items()}
    observations = {day: rows for day, rows in observations.items() if rows}
    issuers = sorted({row["issuerId"] for rows in observations.values() for row in rows})
    errors = {}
    for issuer in issuers:
        remaining = [[row for row in rows if row["issuerId"] != issuer] for rows in observations.values()]
        if all(remaining):
            estimates = ENGINE["pool"]([ENGINE["losses"](rows, methods) for rows in remaining], methods)
            errors[issuer] = {method: estimates[CAPPED]["maePp"] - estimates[method]["maePp"]
                              for method in methods if method != CAPPED}
    extrema = {method: [{"issuerOmitted": issuer, "maeDifferencePp": errors[issuer][method]} for issuer in (
        min(errors, key=lambda sid: errors[sid][method]), max(errors, key=lambda sid: errors[sid][method]))]
        for method in methods if method != CAPPED} if errors else {}
    return {"validOmissions": len(errors), "cappedMaeDifferenceRangePp": extrema}


def historical(pack_path):
    rules, inputs = plan()
    receipt = inputs["fair-value-company-sweep-receipt.json"]
    digest = receipt["objects"]["panels.json"]
    pack = VERIFIED(pack_path, digest)
    assert pack["registrationSha256"] == receipt["registrationSha256"]
    results = {}
    for name in rules["developmentPanels"]:
        panel = pack["panels"][name]
        windows = {period["formation"]: [row | {"issuerId": row["id"], "name": row["id"], "price": 1,
                                                "observed": row["actual"], "indexRatio": period["indexRatio"]}
                                         for row in period["rows"]] for period in panel["formations"]}
        top = {day: largest(rows, rules["largestPerFormation"]) for day, rows in windows.items()}
        horizon = panel["horizon"]
        result = {"horizon": horizon, "fullRoster": score_panel(windows, horizon, rules, inputs),
                  "largestCompanies": score_panel(top, horizon, rules, inputs)}
        if name.startswith("modern"):
            result["fullLeaveOneIssuerOut"] = leave_one_issuer_out(windows, rules["methods"])
            result["largestLeaveOneIssuerOut"] = leave_one_issuer_out(top, rules["methods"])
        results[name] = result
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "developmentPackSha256": digest, "panels": results}


def forward_inputs(recovered, reg):
    rules, inputs = plan()
    registration = inputs["fair-value-recover-balance-forward-registration.json"]
    already_checked, views, receipt = recovered
    assert receipt["registrationSha256"] == rules["inputs"]["fair-value-recover-balance-forward-registration.json"]
    assert receipt["forecastSha256"] == registration["forecastSha256"] == already_checked["forecastSha256"]
    expected = registration["cohorts"][reg["formation"]]
    assert (expected["closeAt"], expected["horizon"]) == (reg["terminalCloseUtc"], reg["scoreHorizon"])
    registered = datetime.fromisoformat(rules["registeredAtUtc"])
    assert datetime.fromisoformat(registration["registeredAtUtc"]) <= registered < datetime.fromisoformat(expected["closeAt"])
    rows = largest(views["recoveredHealth"], rules["largestPerFormation"])
    proof = {"registrationSha256": HASH(REGISTER.read_bytes()), "healthForecastSha256": receipt["forecastSha256"],
             "selectedSecurityIds": [row["securityId"] for row in rows]}
    return rules, inputs, rows, proof


def forward_score(recovered, reg, prices, index_ratio, symbols):
    rules, inputs, selected, proof = forward_inputs(recovered, reg)
    horizon = reg["scoreHorizon"]
    rows = []
    for row in selected:
        sid = row["securityId"]
        evidence = prices[sid]
        assert row["price"] == evidence["formationClose"]
        rows.append(row | {"name": symbols.get(sid, sid), "forecasts": row["forecasts"][str(horizon)],
                           "observed": evidence["observed"][str(horizon)], "indexRatio": index_ratio})
    rate, discount, ranking = context(inputs)
    score = score_date(rows, rules["methods"])
    score["metrics"] = {method: {"maePp": values["maePp"], "rmsePp": math.sqrt(values["msePp2"]),
                                 "signedErrorPp": values["biasPp"]} for method, values in score["metrics"].items()}
    comparison = runpy.run_path(str(HERE / "valuation-research-forward-decision.py"))
    hurdle = (1 + rate) ** horizon / (1 - discount)
    selections = comparison["selections"](rows, (CAPPED, LEAD), hurdle)
    return proof | score | {"thresholdCallDifferenceVersusPrior": comparison["net_hit_bounds"](rows, selections, CAPPED, LEAD, discount),
                           "sameSizeShortlist": RANKING["compare"]({reg["formation"]: rows}, rules["methods"],
                                                                   horizon, rate, discount, ranking, include_size_bounds=True),
                           "companies": [{key: row[key] for key in ("issuerId", "securityId", "name", "weight", "price",
                                                                     "observed", "forecasts")} for row in rows]}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("price_pack", type=Path)
    print(json.dumps(historical(parser.parse_args().price_pack), indent=2, sort_keys=True, allow_nan=False))
