"""Test whether valuation-family disagreement predicts wider price errors."""

import argparse
from datetime import datetime, timezone
import json
import math
from pathlib import Path
import runpy
from statistics import fmean

HERE = Path(__file__).resolve().parent
FAMILIES = runpy.run_path(str(HERE / "valuation-research-valuation-family.py"))
STYLE, RANGES, READ, HASH, RESEARCH = (FAMILIES[key] for key in ("STYLE", "RANGES", "READ", "HASH", "RESEARCH"))
REGISTER = RESEARCH / "fair-value-range-dispersion-registration.json"
RECEIPT = RESEARCH / "fair-value-range-dispersion-receipt.json"
CAP = "equalBlendCappedAt40Pct"
METHODS = ("common", "familyDispersion")


def plan():
    rules = READ(REGISTER)
    inputs = {name: RANGES["verified"](RESEARCH / name, digest) for name, digest in rules["inputs"].items()}
    return rules, inputs


def models(row, family_rules):
    values = FAMILIES["estimates"](row["forecasts"], family_rules)["families"]
    if len(values) < family_rules["minimumFamilies"]:
        return None
    spread = math.log(max(values.values()) / min(values.values()))
    scale = max(-math.log1p(-family_rules["discount"]), spread)
    return row | {"target": row["forecasts"][CAP], "scales": {"common": 1.0, "familyDispersion": scale}}


def fit(windows, levels):
    if not any(windows):
        return None
    result = {}
    for method in METHODS:
        groups = [{"paired": [{"relativeActualToForecast": row["residual"] / row["scales"][method], "weight": row["weight"]}
                              for row in rows]} for rows in windows if rows]
        result[method] = [RANGES["quantile"](groups, level) for level in levels]
    return result


def bounds(row, factors):
    return {method: [row["target"] * math.exp(q * row["scales"][method]) for q in factors[method]] for method in METHODS}


def score_one(row, tail):
    actual = row["observedRelativePrice"]
    scores = {}
    for method, (low, high) in row["intervals"].items():
        assert 0 <= low <= high
        width = high - low
        outside = max(low - actual, actual - high, 0)
        scores[method] = {"inside": float(outside == 0), "widthPp": 100 * width / row["price"],
                          "intervalLossPp": 100 * (width + outside / tail) / row["price"]}
    return scores


def summaries(rows, tail):
    if not rows:
        return {}
    weighted = [(row["weight"], score_one(row, tail)) for row in rows]
    total = sum(weight for weight, _ in weighted)
    return {method: {key: sum(weight * score[method][key] for weight, score in weighted) / total
                     for key in weighted[0][1][method]} for method in METHODS}


def qualify(rows, cap, family_rules, reference, horizon):
    eligible = [row for row in rows if row["weight"] >= cap]
    supported = [priced for row in eligible if (priced := models(row, family_rules)) is not None]
    resolved = [row for row in supported if row["observed"] is not None and row["observed"] > 0]
    results = []
    for row in resolved:
        actual = row["observed"] * (1 + reference) ** horizon / row["indexRatio"]
        results.append(row | {"observedRelativePrice": actual, "residual": math.log(actual / row["target"])})
    return results, {"eligible": len(eligible), "sufficientFamilies": len(supported), "qualifiedMarketPrices": len(results),
                     "eligibleCapital": sum(row["weight"] for row in eligible),
                     "pricedSupportedCapital": sum(row["weight"] for row in results)}


def cross_check(samples, levels, *, exclude_issuer):
    reports = {}
    for day, sample in samples.items():
        training = [rows for name, rows in samples.items() if name != day]
        estimates = []
        common = fit(training, levels)
        for row in sample:
            factors = (fit([[item for item in rows if item["issuerId"] != row["issuerId"]] for rows in training], levels)
                       if exclude_issuer else common)
            if factors:
                estimates.append(row | {"intervals": bounds(row, factors)})
        reports[day] = {"tested": len(estimates), "scores": summaries(estimates, levels[0])}
    by_date = [report["scores"] for report in reports.values() if report["scores"]]
    return {"byFormation": reports, "tested": sum(item["tested"] for item in reports.values()),
            "equalFormationAverage": {method: {key: fmean(report[method][key] for report in by_date)
                                                for key in by_date[0][method]} for method in METHODS} if by_date else {}}


def historical(roots, forecasts, rules, inputs):
    registration = inputs["fair-value-broad-adaptive-style-registration.json"]
    receipt = inputs["fair-value-broad-adaptive-style-receipt.json"]
    book = RANGES["verified"](forecasts, receipt["objects"]["style-forecasts.json"])
    joined = STYLE["join_outcomes"](roots, book, registration)
    windows = {entry["formation"]: joined[name] for name, entry in book["cohorts"].items()}
    terminal = {entry["formation"]: READ(roots / name / "outcome.json")["terminal"]
                for name, entry in book["cohorts"].items()}
    family_rules = inputs["fair-value-valuation-family-registration.json"]
    reference = inputs["fair-value-undervaluation-registration.json"]["benchmarkRates"][0]
    levels = rules["quantiles"]
    assert 0 < levels[0] < levels[1] < 1 and math.isclose(levels[0], 1 - levels[1])
    report = {}
    for cap in rules["capitalizationCutsUsd"]:
        samples, coverage = {}, {}
        for day, rows in windows.items():
            samples[day], coverage[day] = qualify(rows, cap, family_rules, reference, rules["horizon"])
        report[str(cap)] = {
            "coverage": coverage,
            "heldFormation": cross_check(samples, levels, exclude_issuer=False),
            "heldFormationAndIssuer": cross_check(samples, levels, exclude_issuer=True),
            "chronologicalTestFormations": sum(bool(rows) and any(prior and terminal[other] < day for other, prior in samples.items())
                                               for day, rows in samples.items()),
            "forwardCalibration": fit(samples.values(), levels),
        }
    return report


def forward_entry(rows, calibration, family_rules):
    results = {}
    for sid, row in rows.items():
        if (ready := models(row, family_rules)) is not None:
            results[sid] = {"issuerId": row["issuerId"], "price": row["price"], "weight": row["weight"],
                            "target": ready["target"], "intervals": bounds(ready, calibration)}
    return results


def freeze(roots, historical_styles, forward_styles):
    rules, inputs = plan()
    metrics = historical(roots, historical_styles, rules, inputs)
    source = inputs["fair-value-forward-style-receipt.json"]
    pinned = source["objects"]["forward-styles.json"]
    forecast = RANGES["verified"](forward_styles, pinned)
    day = "2021-12-31"
    candidate = forecast["evaluations"][day]
    official = inputs["fair-value-forward-style-registration.json"]["registeredEvaluations"][day]
    assert {key: candidate[key] for key in official} == official and official["horizon"] == rules["horizon"]
    h = str(candidate["horizon"])
    rows = {sid: row | {"forecasts": row["forecasts"][h]} for sid, row in candidate["rows"].items()}
    caps = {cut: forward_entry({sid: row for sid, row in rows.items() if row["weight"] >= int(cut)},
                              report["forwardCalibration"], inputs["fair-value-valuation-family-registration.json"])
            for cut, report in metrics.items()}
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "development": metrics,
            "forward": {"formation": day, "terminalCloseUtc": official["terminalCloseUtc"], "horizon": rules["horizon"],
                        "sourceForecastSha256": pinned, "rowsByCapitalization": caps}}


def review(path, registration, source, rows, *, with_outcomes=False):
    rules, inputs = plan()
    receipt = READ(RECEIPT)
    assert receipt["registrationSha256"] == HASH(REGISTER.read_bytes())
    report = RANGES["verified"](path, receipt["objects"]["range-dispersion.json"])
    assert report["registrationSha256"] == receipt["registrationSha256"]
    frozen = report["forward"]
    assert (registration["formation"], registration["terminalCloseUtc"], registration["scoreHorizon"]) == (
        frozen["formation"], frozen["terminalCloseUtc"], frozen["horizon"])
    assert frozen["sourceForecastSha256"] == source["objects"]["forward-styles.json"]
    close = datetime.fromisoformat(frozen["terminalCloseUtc"])
    assert datetime.fromisoformat(receipt["frozenAtUtc"]) < close
    if with_outcomes:
        assert datetime.now(timezone.utc) > close
    result = {}
    rate = inputs["fair-value-undervaluation-registration.json"]["benchmarkRates"][0]
    for minimum, scores in report["development"].items():
        roster = {row["securityId"]: row for row in rows if row["weight"] >= int(minimum)}
        intervals = forward_entry(roster, scores["forwardCalibration"], inputs["fair-value-valuation-family-registration.json"])
        assert intervals == frozen["rowsByCapitalization"][minimum]
        values = {"eligible": len(roster), "sufficientFamilies": len(intervals)}
        if with_outcomes:
            resolved = [row | {"observedRelativePrice": roster[sid]["observed"] * (1 + rate) ** frozen["horizon"] / roster[sid]["indexRatio"]}
                        for sid, row in intervals.items() if roster[sid]["observed"] is not None]
            values.update({"matched": len(resolved), "scores": summaries(resolved, rules["quantiles"][0]),
                           "matchedCapitalShare": sum(row["weight"] for row in resolved) / sum(row["weight"] for row in roster.values())
                           if roster else None})
        result[minimum] = values
    return {"sourceSha256": receipt["objects"]["range-dispersion.json"], "capitalizationCuts": result}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("roots", "historical_styles", "forward_styles"):
        parser.add_argument(name, type=Path)
    print(json.dumps(freeze(**vars(parser.parse_args())), indent=2, sort_keys=True, allow_nan=False))
