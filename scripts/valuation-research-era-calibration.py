"""Check whether five-year valuation ranges transfer to a later market era."""

import argparse
from datetime import datetime
from hashlib import sha256
import json
from pathlib import Path
import runpy
from statistics import fmean


HERE = Path(__file__).resolve().parent
RANGES = runpy.run_path(str(HERE / "valuation-research-decision-ranges.py"))
RESEARCH, READ, VERIFIED = (RANGES[key] for key in ("RESEARCH", "READ", "verified"))
REGISTRATION = RESEARCH / "fair-value-era-calibration-registration.json"
FORWARD_FORECASTS = RESEARCH / "fair-value-era-calibration-forecasts.json"
FORWARD_RECEIPT = RESEARCH / "fair-value-era-calibration-freeze.json"
CAPPED, FIXED = "equalBlendCappedAt40Pct", "fixed10"
MODES = ("actualPrice", "priceRelativeToIndex")


def residual_sample(training, issuer, method, reference, mode):
    groups = []
    for period in training:
        scale = reference / period["indexRatio"] if mode == "priceRelativeToIndex" else 1
        rows = [{"weight": row["weight"], "relativeActualToForecast": row["actual"] * scale / row["forecasts"][method]}
                for row in period["rows"] if row["actual"] is not None and row["id"] != issuer]
        if rows:
            groups.append({"paired": rows})
    return groups


def exceedance_probability(groups, threshold):
    return fmean(sum(row["weight"] for row in group["paired"] if row["relativeActualToForecast"] > threshold)
                 / sum(row["weight"] for row in group["paired"]) for group in groups)


def interval_score(actual, interval, quantiles):
    low, high = interval
    outside = max(low - actual, actual - high, 0)
    return {"coverage": float(outside == 0), "widthPp": 100 * (high - low),
            "intervalLossPp": 100 * (high - low + outside / quantiles[0])}


def forecast_issuer(row, training, reference, discount, rules):
    target_to_beat = reference / (1 - discount)
    probabilities, intervals = {}, {}
    for method in rules["methods"]:
        target = row["forecasts"][method]
        relative = residual_sample(training, row["id"], method, reference, "priceRelativeToIndex")
        probabilities[method] = exceedance_probability(relative, target_to_beat / target)
        nominal = residual_sample(training, row["id"], method, reference, "actualPrice")
        intervals[method] = {mode: [target * RANGES["quantile"](sample, level) for level in rules["quantiles"]]
                             for mode, sample in zip(MODES, (nominal, relative), strict=True)}
    return {"weight": row["weight"], "scores": probabilities, "intervals": intervals}


def evaluate_issuer(forecast, actual, reference, index_ratio, discount, quantiles):
    winner, ranges = None, {}
    if actual is not None:
        winner = actual > index_ratio / (1 - discount)
        observations = {"actualPrice": actual, "priceRelativeToIndex": actual * reference / index_ratio}
        ranges = {method: {mode: interval_score(observations[mode], interval, quantiles)
                           for mode, interval in intervals.items()}
                  for method, intervals in forecast["intervals"].items()}
    return forecast | {"winner": winner, "ranges": ranges}


def weighted(rows, get):
    return sum(row["weight"] * get(row) for row in rows) / sum(row["weight"] for row in rows)


def brier_loss(row, method, winner):
    return (row["scores"][method] - float(winner)) ** 2


def paired_bounds(rows, method):
    def bound(row, extreme):
        possible = (False, True) if row["winner"] is None else (row["winner"],)
        return extreme(brier_loss(row, method, outcome) - brier_loss(row, FIXED, outcome) for outcome in possible)
    return [weighted(rows, lambda row: bound(row, extreme)) for extreme in (min, max)]


def summarize_rows(rows, methods):
    matched = [row for row in rows if row["winner"] is not None]
    by_method = {}
    for method in methods:
        loss = weighted(matched, lambda row: brier_loss(row, method, row["winner"])) if matched else None
        intervals = {mode: {key: weighted(matched, lambda row: row["ranges"][method][mode][key])
                            for key in matched[0]["ranges"][method][mode]} for mode in MODES} if matched else {}
        by_method[method] = {"brier": loss, "brierDifferenceBoundsVsFixed": paired_bounds(rows, method), "intervals": intervals}
    return {"eligible": len(rows), "matched": len(matched), "winners": sum(row["winner"] for row in matched),
            "matchedCapitalShare": sum(row["weight"] for row in matched) / sum(row["weight"] for row in rows),
            "models": by_method}


def aggregate(periods, methods):
    result = {}
    for method in methods:
        scores = [period["models"][method] for period in periods]
        result[method] = {"brier": fmean(score["brier"] for score in scores),
                          "brierDifferenceBoundsVsFixed": [fmean(score["brierDifferenceBoundsVsFixed"][i]
                                                                  for score in scores) for i in (0, 1)],
                          "intervals": {mode: {key: fmean(score["intervals"][mode][key] for score in scores)
                                               for key in scores[0]["intervals"][mode]} for mode in MODES}}
    return result


def plan(pack_path):
    rules = READ(REGISTRATION)
    inputs = {name: VERIFIED(RESEARCH / name, digest) for name, digest in rules["inputs"].items()}
    receipt = inputs["fair-value-company-sweep-receipt.json"]
    pack_pin = receipt["objects"]["panels.json"]
    pack = VERIFIED(pack_path, pack_pin)
    assert pack["registrationSha256"] == receipt["registrationSha256"]
    benchmark = inputs["fair-value-undervaluation-registration.json"]
    horizon, discount = rules["horizon"], benchmark["minimumDiscount"]
    reference = (1 + benchmark["benchmarkRates"][0]) ** horizon
    groups = {name: pack["panels"][name] for name in rules["calibrationPanels"] + rules["evaluationPanels"]}
    assert all(group["horizon"] == horizon for group in groups.values())
    training = [period for name in rules["calibrationPanels"] for period in groups[name]["formations"]]
    return rules, inputs, pack_pin, reference, discount, groups, training


def analyze(pack_path):
    rules, _, pack_pin, reference, discount, groups, training = plan(pack_path)
    evaluations = {}
    for name in rules["evaluationPanels"]:
        details = []
        for period in groups[name]["formations"]:
            assert all(row["terminal"] < period["formation"] for row in training), "Evaluation must follow calibration."
            rows = [evaluate_issuer(forecast_issuer(row, training, reference, discount, rules), row["actual"], reference,
                                    period["indexRatio"], discount, rules["quantiles"]) for row in period["rows"]]
            details.append({"formation": period["formation"], "terminal": period["terminal"]} |
                           summarize_rows(rows, rules["methods"]))
        result = aggregate(details, rules["methods"])
        evaluations[name] = {"summary": result, "byFormation": details,
                             "passesDiscoveryGate": result[CAPPED]["brier"] < result[FIXED]["brier"] and
                             result[CAPPED]["brierDifferenceBoundsVsFixed"][1] < 0}
    return {"registrationSha256": sha256(REGISTRATION.read_bytes()).hexdigest(), "packSha256": pack_pin,
            "trainingPeriods": [{"formation": p["formation"], "terminal": p["terminal"],
                                 "matchedBeforeIssuerExclusion": sum(row["actual"] is not None for row in p["rows"])}
                                for p in training], "evaluations": evaluations}


def freeze_forward(pack_path, recovered_path, timestamp):
    rules, inputs, pack_pin, reference, discount, _, training = plan(pack_path)
    registration = inputs["fair-value-recover-balance-forward-registration.json"]
    recovered = VERIFIED(recovered_path, registration["forecastSha256"])
    horizon = rules["horizon"]
    cohorts = {}
    rows = []
    for formation, cohort in registration["cohorts"].items():
        if cohort["horizon"] != horizon:
            continue
        original = recovered["cohorts"][cohort["cohort"]]
        assert original["formation"] == formation
        assert all(period["terminal"] < formation for period in training)
        assert datetime.fromisoformat(registration["registeredAtUtc"]) <= datetime.fromisoformat(timestamp) < datetime.fromisoformat(cohort["closeAt"])
        cohorts[formation] = {key: cohort[key] for key in ("terminal", "horizon", "closeAt", "formationRegistrationSha256")}
        cohorts[formation]["eligible"] = cohort["recoveredHealthCompanies"]
        for row in original["rows"]:
            if not row["healthy"]:
                continue
            price = row["price"]
            prices = {method: row["forecasts"][str(horizon)][method] / price for method in rules["methods"]}
            source = {"id": row["issuerId"], "weight": row["weight"], "forecasts": prices}
            rows.append({"formation": formation, "securityId": row["securityId"], "issuerId": row["issuerId"],
                         "price": price} | forecast_issuer(source, training, reference, discount, rules))
    return {"registrationSha256": sha256(REGISTRATION.read_bytes()).hexdigest(), "packSha256": pack_pin,
            "recoveredForecastSha256": registration["forecastSha256"], "frozenAtUtc": timestamp,
            "referencePriceRatio": reference, "discount": discount, "cohorts": cohorts, "companies": rows}


def checked_forward(recovered, reg, horizon):
    rules = READ(REGISTRATION)
    receipt = READ(FORWARD_RECEIPT)
    digest = receipt["forecastSha256"]
    book = VERIFIED(FORWARD_FORECASTS, digest)
    assert book["registrationSha256"] == receipt["registrationSha256"] == sha256(REGISTRATION.read_bytes()).hexdigest()
    assert book["frozenAtUtc"] == receipt["frozenAtUtc"]
    assert datetime.fromisoformat(book["frozenAtUtc"]) < datetime.fromisoformat(reg["terminalCloseUtc"])
    identity = book["cohorts"][reg["formation"]]
    assert identity == receipt["cohorts"][reg["formation"]]
    assert (identity["horizon"], identity["terminal"], identity["closeAt"]) == (horizon, reg["terminal"], reg["terminalCloseUtc"])
    recovery_rules, views, source = recovered
    assert book["recoveredForecastSha256"] == source["forecastSha256"]
    assert identity["formationRegistrationSha256"] == recovery_rules["cohorts"][reg["formation"]]["formationRegistrationSha256"]
    rows = [row for row in book["companies"] if row["formation"] == reg["formation"]]
    by_security = {row["securityId"]: row for row in rows}
    assert len(by_security) == len(rows) == identity["eligible"]
    assert by_security.keys() == {row["securityId"] for row in views["recoveredHealth"]}
    for row in views["recoveredHealth"]:
        estimate = by_security[row["securityId"]]
        assert all(estimate[key] == row[key] for key in ("issuerId", "price", "weight"))
        assert set(estimate["scores"]) == set(estimate["intervals"]) == set(rules["methods"])
    return book, rows, rules, {"registrationSha256": book["registrationSha256"],
                              "forecastSha256": digest, "eligibleCompanies": len(rows)}


def forward_score(checked, prices, index_ratio):
    book, rows, rules, proof = checked
    scored = []
    for row in rows:
        price = prices[row["securityId"]]
        assert price["formationClose"] == row["price"]
        terminal = price["observed"][str(rules["horizon"])]
        actual = None if terminal is None else terminal / row["price"]
        scored.append(evaluate_issuer(row, actual, book["referencePriceRatio"], index_ratio, book["discount"], rules["quantiles"]))
    return proof | summarize_rows(scored, rules["methods"])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("price_pack", type=Path)
    parser.add_argument("--freeze", type=Path)
    parser.add_argument("--as-of")
    args = parser.parse_args()
    if args.freeze:
        if not args.as_of:
            parser.error("Supply the recorded freeze time with --as-of.")
        formatter = runpy.run_path(str(HERE / "valuation-research-company-decision.py"))["snapshot_json"]
        print(formatter(freeze_forward(args.price_pack, args.freeze, args.as_of)))
    else:
        print(json.dumps(analyze(args.price_pack), indent=2, sort_keys=True, allow_nan=False))
