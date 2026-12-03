"""Evaluate frozen company calls against a registered quote-based price path."""

import argparse
import hashlib
import json
from pathlib import Path
import runpy

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research" / "valuation"
REGISTRATION = RESEARCH / "fair-value-undervaluation-registration.json"


def read(path):
    return json.loads(path.read_bytes())


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def evaluate(rows, signals, outcomes, horizon, rules, extra_prices=None):
    extra_prices = extra_prices or {}
    screened = []
    unknown_growth = []
    for row in rows:
        ticker = row["ticker"]
        signal = signals[row["issuerId"]]
        if signal is None:
            unknown_growth.append(row["weight"])
        elif signal["revenueGrowth"] > 0:
            prices = {**row["forecasts"][str(horizon)], **extra_prices.get(ticker, {})}
            screened.append((row, prices, outcomes[ticker]))
    models = rules["models"] + (rules["additionalModels"] if extra_prices else [])
    assert all(all(model in prices for model in models) for _, prices, _ in screened)
    flags = {}
    for rate in rules["benchmarkRates"]:
        observations = [
            {"ticker": row["ticker"], "weight": row["weight"], "formationClose": row["price"],
             "hurdle": hurdle, "actual": actual,
             "clearedHurdle": None if actual is None else actual >= hurdle,
             "forecasts": {model: prices[model] for model in models},
             "flaggedBy": [model for model in models if prices[model] >= hurdle]}
            for row, prices, actual in screened
            for hurdle in [row["price"] * (1 + rate) ** horizon / (1 - rules["minimumDiscount"])]
        ]
        observed = [r for r in observations if r["actual"] is not None]
        winners = [r for r in observed if r["clearedHurdle"]]
        results = {}
        for model in models:
            calls = [r for r in observations if model in r["flaggedBy"]]
            scored = [r for r in calls if r["actual"] is not None]
            hits = sum(r["clearedHurdle"] for r in scored)
            unknown = len(calls) - len(scored)
            results[model] = {
                "flagged": len(calls), "matchedCalls": len(scored), "hits": hits,
                "falsePositives": len(scored) - hits, "missedWinners": len(winners) - hits,
                "precision": hits / len(scored) if scored else None,
                "recall": hits / len(winners) if winners else None,
                "precisionBounds": [hits / len(calls), (hits + unknown) / len(calls)] if calls else None,
            }
        flags[str(rate)] = {"qualifiedGrowthIssuers": len(observations), "matched": len(observed),
                            "matchedWeight": sum(r["weight"] for r in observed),
                            "winners": len(winners), "baseRate": len(winners) / len(observed) if observed else None,
                            "models": results, "companies": observations}
    return {"unknownGrowthCount": len(unknown_growth), "unknownGrowthWeight": sum(unknown_growth),
            "fullEligibleWeight": sum(r["weight"] for r in rows), "benchmarks": flags}


def summarize(windows, rules):
    result = {}
    for horizon in sorted({w["horizon"] for w in windows}):
        result[str(horizon)] = {}
        for rate in map(str, rules["benchmarkRates"]):
            group = [w["benchmarks"][rate] for w in windows if w["horizon"] == horizon]
            matched = sum(r["matched"] for r in group)
            winners = sum(r["winners"] for r in group)
            summaries = {}
            for model in rules["models"]:
                cases = {k: sum(r["models"][model][k] for r in group)
                         for k in ("flagged", "matchedCalls", "hits", "falsePositives", "missedWinners")}
                called_companies = {r["ticker"] for w in group for r in w["companies"] if model in r["flaggedBy"]}
                summaries[model] = {**cases, "distinctTickersFlagged": len(called_companies),
                                    "precision": cases["hits"] / cases["matchedCalls"] if cases["matchedCalls"] else None,
                                    "recall": cases["hits"] / winners if winners else None}
            result[str(horizon)][rate] = {"formationCount": len(group), "matchedCompanyObservations": matched,
                                          "winners": winners, "baseRate": winners / matched if matched else None,
                                          "models": summaries}
    return result


def historical(directory, rules):
    expected = runpy.run_path(str(Path(__file__).with_name("valuation-research-expected-price.py")))
    prior, sample_windows, op_rules, main_book, dec20, dec21 = expected["validation_inputs"](directory)
    signals = {}
    for window in prior["formations"]:
        signals[window["formation"]] = {r["issuerId"]: r["signals"] for r in window["issuers"]}
    for name, freeze, key in (
        ("five/forecast.json", "september-2021-five-year", "forecast.json"),
        ("march-2020-forecast.json", "march-2020-seven-year", "forecast.json"),
        ("september-2003-forecasts.json", "september-2003-seven-year", "forecasts.json"),
    ):
        formation = expected["PRIOR"]["frozen_file"](directory / name, f"fair-value-{freeze}-freeze.json", key)
        signals[formation["formation"]] = {r["issuerId"]: r["signals"] for r in formation["included"]}
    for formation in (dec20, dec21):
        signals[formation["formation"]] = {r["issuerId"]: r["signals"] for r in formation["eligible"]}
    assert set(signals) == set(main_book) and {h for _, h in sample_windows} == set(op_rules["horizons"])
    windows = [{"formation": day, "horizon": years,
                **evaluate(sample["rows"], signals[day],
                           dict.fromkeys([r["ticker"] for r in sample["rows"]], None) |
                           {r["ticker"]: price for r, price in sample["matched"]}, years, rules)}
               for (day, years), sample in sample_windows.items()]
    summary = summarize(windows, rules)
    for window in windows:
        for result in window["benchmarks"].values():
            companies = result.pop("companies")
            result["calls"] = [row for row in companies if row["flaggedBy"]]
            result["largestMissedByLead"] = sorted(
                (row for row in companies if row["clearedHurdle"] and "upsideProtected" not in row["flaggedBy"]),
                key=lambda row: -row["weight"],
            )[:3]
    return {"role": rules["role"], "registrationSha256": digest(REGISTRATION),
            "scope": "Overlapping historical development windows. Company counts can repeat across formations.",
            "byHorizon": summary, "windows": windows}


def new_endpoint(formation, forecast_sha, rows, horizon, terminal, marks, extra_prices=None):
    rules = read(REGISTRATION)
    reference = rules["forwardValidation"]
    assert (formation, forecast_sha, horizon, terminal) == (
        reference["formation"], reference["forecastSha256"], reference["horizon"], reference["terminal"])
    return {"registrationSha256": digest(REGISTRATION), "horizon": horizon, "terminal": terminal,
            **evaluate(rows, {r["issuerId"]: r["signals"] for r in rows}, marks, horizon, rules, extra_prices)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("restored", type=Path)
    args = parser.parse_args()
    print(json.dumps(historical(args.restored, read(REGISTRATION)), indent=2))
