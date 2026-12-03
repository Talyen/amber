"""Test a single filed operating earnings acceleration adjustment."""

import argparse
from datetime import date, datetime
import json
import math
from pathlib import Path
import runpy
from statistics import fmean, median

HERE = Path(__file__).resolve().parent
STYLE = runpy.run_path(str(HERE / "valuation-research-broad-adaptive-style.py"))
RANKING = runpy.run_path(str(HERE / "valuation-research-shortlist-ranking.py"))
TRANSFER = runpy.run_path(str(HERE / "valuation-research-capped-combination-transfer.py"))
READ, HASH, RESEARCH = (STYLE[key] for key in ("READ", "HASH", "RESEARCH"))
REGISTER = RESEARCH / "fair-value-operating-acceleration-registration.json"
RECEIPT = RESEARCH / "fair-value-operating-acceleration-receipt.json"
METHODS = ("equalBlendCappedAt40Pct", "accelerationCapped", "growthAtReasonablePrice", "accelerationGrowthPrice", "fixed10")
CAPPED, ADJUSTED, GROWTH, ADJUSTED_GROWTH, FIXED = METHODS


def pinned(path, digest):
    data = path.read_bytes()
    assert HASH(data) == digest, path
    return data


def acceleration(row, history):
    comparative_end = datetime.strptime(row["basis"]["fiscalMonths"][1], "%Y%m%d").date()
    annual = sorted((record for record in history if date.fromisoformat(record["periodEnd"]) <= comparative_end),
                    key=lambda record: record["periodEnd"], reverse=True)[:2]
    if len(annual) < 2 or min(record["operatingIncome"] for record in annual) <= 0:
        return None
    newer, older = (date.fromisoformat(record["periodEnd"]) for record in annual)
    days = (newer - older).days
    if not 345 <= days <= 385 or (comparative_end - newer).days > 385:
        return None
    current, prior = (row["facts"][name] for name in ("current", "prior"))
    assert min(current["operatingIncome"], current["days"], prior["operatingIncome"], prior["days"]) > 0
    recent = math.log((current["operatingIncome"] / current["days"]) / (prior["operatingIncome"] / prior["days"]))
    normal = math.log(annual[0]["operatingIncome"] / annual[1]["operatingIncome"]) * 365.2425 / days
    return {"recent": recent, "previous": normal, "raw": recent - normal,
            "comparisonAccessions": [record["accession"] for record in annual]}


def freeze(root):
    rules = READ(REGISTER)
    economics = json.loads(pinned(RESEARCH / "fair-value-business-economics-registration.json", rules["operatingRulesSha256"]))
    candidates = json.loads(pinned(TRANSFER["REGISTER"], rules["cappedRulesSha256"]))["candidates"]
    limit = economics["maxRelativeOperatingLogGrowth"]
    forecasts = {}
    for cohort, spec in rules["cohorts"].items():
        day, files = spec["formation"], spec["files"]
        original = json.loads(pinned(root / cohort / "forecast.json", files["forecast.json"]))
        financials = json.loads(pinned(root / cohort / "financials.json", files["financials.json"]))
        assert original["formation"] == day and original["inputSha256"] == files["financials.json"]
        inputs = {row["securityId"]: row for row in financials["inputRows"][day]}
        eligible = {row["securityId"]: row for row in original["rows"] if row["eligible"]}
        signals = {}
        for sid, row in eligible.items():
            source = inputs[sid]
            assert row["issuerId"] == source["issuerId"] and row["basis"]["accession"] == source["filing"]["accession"]
            signals[sid] = acceleration(row, source["annuals"])
        center = median(signal["raw"] for signal in signals.values() if signal is not None)
        rows = {}
        for sid, row in eligible.items():
            signal = signals[sid]
            adjustment = max(-limit, min(limit, signal["raw"] - center)) if signal is not None else 0.0
            scale = math.exp(adjustment)
            prices = {}
            for h, point in row["forecasts"].items():
                base = point[CAPPED] if CAPPED in point else TRANSFER["prepared"](row, h, candidates)["forecasts"][h][CAPPED]
                prices[h] = {CAPPED: base, ADJUSTED: base * scale, GROWTH: point[GROWTH],
                             ADJUSTED_GROWTH: point[GROWTH] * scale, FIXED: point[FIXED]}
            rows[sid] = {key: row[key] for key in ("issuerId", "price", "weight")} | {
                "signal": signal, "adjustment": adjustment, "prices": prices}
        forecasts[cohort] = {"formation": day, "sourceForecastSha256": files["forecast.json"], "medianRawAcceleration": center,
                             "rows": rows}
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "cohorts": forecasts}


def summarize_eps(windows, cap, forecast_name, horizon):
    errors = {}
    for day, rows in windows.items():
        included = [row for row in rows if row["weight"] >= cap and row["actualOperatingEps"] > 0]
        if not included:
            continue
        total = sum(row["weight"] for row in included)
        per_company = [(row["weight"], math.log(row["forecastOperatingEps"][forecast_name] / row["actualOperatingEps"]),
                        row["adjustment"]) for row in included]
        scale = 100 / (horizon * total)
        errors[day] = {"matched": len(included), "original": scale * sum(w * abs(e) for w, e, _ in per_company),
                       "adjusted": scale * sum(w * abs(e + delta) for w, e, delta in per_company)}
    if not errors:
        return None
    return {"byFormation": errors, **{key: fmean(row[key] for row in errors.values()) for key in ("original", "adjusted")}}


def score(frozen_path, development):
    rules, receipt = READ(REGISTER), READ(RECEIPT)
    raw = pinned(frozen_path, receipt["objects"]["forecasts.json"])
    frozen = json.loads(raw)
    assert frozen["registrationSha256"] == receipt["registrationSha256"] == HASH(REGISTER.read_bytes())
    cap = rules["minimumCapitalization"]
    ranking_rules = json.loads(pinned(RANKING["REGISTER"], rules["shortlistRulesSha256"]))
    reference = STYLE["ECONOMICS"]["CALLS"]["REGISTRATION"]
    calls = json.loads(pinned(reference, rules["decisionRulesSha256"]))
    rate, discount = calls["benchmarkRates"][0], calls["minimumDiscount"]
    earned = json.loads(pinned(development / "earnings-score.json", rules["developmentEarningsSha256"]))
    eps_rows = {window["formation"]: window["rows"] for window in earned["windows"]}
    price_windows, earnings_windows, coverage = {}, {}, {}
    for name, spec in rules["cohorts"].items():
        if "development" not in spec:
            continue
        trial = spec["development"]
        outcome = json.loads(pinned(development / name / "outcome.json", trial["files"]["outcome.json"]))
        index = development / name / "sp500.csv"
        pinned(index, trial["files"]["sp500.csv"])
        closes = STYLE["RANGES"]["BROAD"]["V"]["market_closes"](index)
        day, terminal, horizon = spec["formation"], outcome["terminal"], trial["horizon"]
        cohort = frozen["cohorts"][name]
        assert (day, horizon) == (outcome["formation"], outcome["horizon"])
        assert (outcome.get("forecastSha256") or outcome["originalForecastSha256"]) == cohort["sourceForecastSha256"]
        index_ratio = closes[terminal] / closes[day]
        cases = {case["securityId"]: case for case in outcome["cases"] if case["healthy"]}
        rows = cohort["rows"]
        assert cases.keys() == rows.keys()
        large = {sid: row for sid, row in rows.items() if row["weight"] >= cap}
        price_windows.setdefault(horizon, {})[day] = [
            {**row, "forecasts": row["prices"][str(horizon)], "name": cases[sid]["ticker"] or sid,
             "observed": cases[sid]["observedPrice"], "indexRatio": index_ratio} for sid, row in large.items()]
        actuals = outcome.get("operatingEarningsReadout", {}).get("cases", eps_rows.get(day, []))
        earnings_windows.setdefault(horizon, {})[day] = [
            row | {"adjustment": rows[row["securityId"]]["adjustment"]} for row in actuals if row.get("actualOperatingEps")]
        coverage[day] = {"largeCompanies": len(large),
                         "signalAvailable": sum(row["signal"] is not None for row in large.values())}
    comparisons = {}
    for horizon, groups in price_windows.items():
        eps = {method: result for method in ("salesMarginAndShares", GROWTH)
               if (result := summarize_eps(earnings_windows[horizon], cap, method, horizon)) is not None}
        comparisons[horizon] = {"price": STYLE["report_methods"](groups, METHODS, rate, discount, horizon),
                                "sameSize": RANKING["compare"](groups, METHODS, horizon, rate, discount, ranking_rules),
                                "annualEpsLogMaePp": eps}
    advance = all(
        all(result["price"][group][ADJUSTED][metric] < result["price"][group][CAPPED][metric]
            for group in ("error", "withoutLargestEachDate") for metric in ("maePp", "rmsePp"))
        and result["sameSize"]["methods"][ADJUSTED]["hits"] >= result["sameSize"]["methods"][CAPPED]["hits"]
        for result in comparisons.values())
    return {"registrationSha256": frozen["registrationSha256"], "forecastSha256": HASH(raw), "signalCoverage": coverage,
            "development": comparisons, "advanceCandidate": advance}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("freeze").add_argument("formations", type=Path)
    evaluate = commands.add_parser("score")
    evaluate.add_argument("forecasts", type=Path)
    evaluate.add_argument("development", type=Path)
    args = parser.parse_args()
    result = freeze(args.formations) if args.command == "freeze" else score(args.forecasts, args.development)
    print(json.dumps(result, indent=2, sort_keys=True, allow_nan=False))
