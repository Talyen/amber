"""Measure the live shortlist's operating sensitivities on frozen historical cohorts."""

import argparse
from collections import Counter
from datetime import datetime
import json
import math
from pathlib import Path
import runpy
import statistics

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research" / "valuation"
REGISTRATION = RESEARCH / "fair-value-shortlist-underwriting-validation-registration.json"
UNDERWRITING = runpy.run_path(str(Path(__file__).with_name("valuation-research-shortlist-underwriting.py")))
VALIDATION = runpy.run_path(str(Path(__file__).with_name("valuation-research-shortlist-validation.py")))
READ, HASH = VALIDATION["READ"], VALIDATION["HASH"]
PRIMARY = VALIDATION["PRIMARY"]
BASE_SCORE = RESEARCH / "fair-value-shortlist-validation-scorecard.json"
RECEIPT = RESEARCH / "fair-value-shortlist-underwriting-validation-receipt.json"
BASE = ("fixed8", "fixed10", "upsideProtected", PRIMARY)


def registration():
    rules = READ(REGISTRATION)
    for file, expected in rules["inputs"].items():
        assert HASH((RESEARCH / file).read_bytes()) == expected, file
    return rules


def freeze(directory, cash_file, facts_directory, shortlist):
    rules = registration()
    assert HASH(shortlist.read_bytes()) == READ(BASE_SCORE)["forecastSha256"]
    prior = READ(shortlist)
    growth_rules = READ(VALIDATION["REGISTRATION"])
    health_rules = READ(VALIDATION["ECONOMICS"]["REGISTER"])
    assert HASH(VALIDATION["REGISTRATION"].read_bytes()) == prior["registrationSha256"]
    reference = {"horizons": [3, 5, 7], "compression": 0.8,
                 "threshold": READ(VALIDATION["CALLS"]["REGISTRATION"])["minimumDiscount"]}
    cohorts = {}
    for day, book, sources, raw_facts in VALIDATION["prepare_formations"](directory, cash_file, facts_directory, growth_rules):
        rows = prior["cohorts"][day]
        health = VALIDATION["CURRENT"]["balance_sheet_health"]
        frozen_rows = []
        for row, original in zip(book["rows"], rows, strict=True):
            cik = row["issuerId"]
            assert (cik, row["price"], row["forecasts"]) == (original["issuerId"], original["price"], original["forecasts"])
            assert health({**row, "filing": sources[cik]["filing"]}, raw_facts[cik], health_rules) == original["health"]
            forecast = {h: {k: estimates[k] for k in BASE} for h, estimates in row["forecasts"].items()}
            for estimates in forecast.values():
                estimates.update(dict.fromkeys(rules["methods"]))
            eligible = original["excludedBeforeValuation"] is None and original["health"]["pass"]
            annual = UNDERWRITING["annual_rates"](row["annualRecords"], 3) if eligible else []
            if annual:
                assert all(record["filed"] < day for record in row["annualRecords"])
                row_with_facts = {**row, "facts": sources[cik]["facts"]}
                assumptions, horizons, _ = UNDERWRITING["operating_scenarios"](row_with_facts, book["medianMultiple"], reference)
                for h, scenario in horizons.items():
                    for method in rules["methods"]:
                        case = scenario["exitCases"].get(method, {})
                        forecast[h][method] = case.get("sensitivityValueFromReportedSalesGrowth")
                evidence = {"annualReports": assumptions["annualRecordsNewestFirst"],
                            "currentDilutedShares": assumptions["currentDilutedShares"],
                            "annualizedRevenueBase": assumptions["annualizedReportedRevenueBase"],
                            "filing": sources[cik]["filing"]}
            else:
                evidence = None
            frozen_rows.append({**{k: row[k] for k in ("ticker", "issuerId", "securityId", "price", "weight")},
                                "eligible": eligible, "forecasts": forecast, "underwritingEvidence": evidence})
        cohorts[day] = frozen_rows
    assert set(cohorts) == set(prior["cohorts"])
    return {"role": rules["role"], "registrationSha256": HASH(REGISTRATION.read_bytes()),
            "priorForecastSha256": HASH(shortlist.read_bytes()), "cohorts": cohorts, "scenarioThreshold": reference}


def classify_calls(rows, methods, horizon, rate, threshold):
    factor = (1 + rate) ** horizon / (1 - threshold)
    evaluated = []
    for row in rows:
        estimates = row["forecasts"][str(horizon)]
        needed = row["price"] * factor
        supported = {name for name in (*methods, PRIMARY) if estimates[name] is not None and estimates[name] >= needed}
        tests = sorted(supported | {f"{name}ConfirmsGrowth" for name in methods if {name, PRIMARY} <= supported})
        evaluated.append({"ticker": row["ticker"], "price": row["price"], "actual": row.get("actual"), "needed": needed,
                          "eligibleForPriceTest": "healthy", "calledBy": tests})
    return evaluated


def measures(rows, methods, horizon, rate, threshold, actual_market_ratio):
    resolved = {r["ticker"]: r["actual"] for r in rows}
    evaluated = classify_calls(rows, methods, horizon, rate, threshold)
    factor = (1 + rate) ** horizon / (1 - threshold)

    factors = {"fixedHurdle": factor, "beatIndex": actual_market_ratio, "beatIndexBy25Pct": actual_market_ratio / (1 - threshold)}
    comparisons = {}
    for outcome, required_factor in factors.items():
        def winner(row):
            if row["actual"] is None:
                return None
            required = row["price"] * required_factor
            return row["actual"] >= required if outcome == "fixedHurdle" else row["actual"] > required

        judged = [{**r, "winner": winner(r)} for r in evaluated]
        comparisons[outcome] = {method: VALIDATION["scores_for"](judged, {"healthy"}, resolved, method)
                                for method in (PRIMARY, *methods, *(f"{name}ConfirmsGrowth" for name in methods))}
    return comparisons, [r for r in evaluated if r["calledBy"]]


def errors(rows, h, methods):
    available = [row for row in rows if row["actual"] is not None
                 and all(row["forecasts"][str(h)][name] is not None for name in methods)]
    weight = sum(row["weight"] for row in available)
    if not weight:
        return {"measured": 0, "scores": {}}
    by_model = {}
    for name in methods:
        changes = [100 * (r["forecasts"][str(h)][name] - r["actual"]) / r["price"] for r in available]
        mae = sum(r["weight"] * abs(delta) for r, delta in zip(available, changes, strict=True)) / weight
        mse = sum(r["weight"] * delta ** 2 for r, delta in zip(available, changes, strict=True)) / weight
        by_model[name] = {"meanAbsoluteErrorPp": mae, "meanSquaredErrorPp": mse}
    return {"measured": len(available), "scores": by_model}


def evaluate(forecast_file, forecast_sha, directory, market_file):
    rules = registration()
    assert HASH(forecast_file.read_bytes()) == forecast_sha
    book = READ(forecast_file)
    assert book["registrationSha256"] == HASH(REGISTRATION.read_bytes())
    baseline = READ(BASE_SCORE)
    assert book["priorForecastSha256"] == baseline["forecastSha256"]
    benchmark = READ(VALIDATION["CALLS"]["REGISTRATION"])
    threshold = benchmark["minimumDiscount"]
    methods = rules["methods"]
    samples = VALIDATION["EXPECTED"]["validation_inputs"](directory)[1]
    market = VALIDATION["market_path"](market_file)
    prior_coverage = {(row["formation"], row["horizon"]): row for row in baseline["coverageByWindow"]}
    reports = []
    for (day, horizon), (terminal, market_ratio) in market.items():
        sample = samples[(day, horizon)]
        baseline_rows = book["cohorts"][day]
        VALIDATION["NORMAL"]["verify_roster"](baseline_rows, sample["rows"], horizon)
        observed = {row["ticker"]: mark for row, mark in sample["matched"]}
        rows = [{**r, "actual": observed.get(r["ticker"])} for r in baseline_rows if r["eligible"]]
        coverage = prior_coverage[(day, horizon)]
        assert len(rows) == coverage["qualifiedHealthyGrowing"]
        assert sum(r["actual"] is not None for r in rows) == coverage["matchedHealthy"]
        by_rate, call_records = {}, {}
        for rate in benchmark["benchmarkRates"]:
            counts, calls = measures(rows, methods, horizon, rate, threshold, market_ratio)
            by_rate[str(rate)], call_records[str(rate)] = counts, calls
        reports.append({"formation": day, "horizon": horizon, "terminal": terminal,
                        "coverage": {name: sum(r["forecasts"][str(horizon)][name] is not None for r in rows) for name in methods},
                        "counts": by_rate, "calls": call_records,
                        "priceErrorOnCommonRows": errors(rows, horizon, (*BASE, *methods))})

    totals = {}
    for horizon in sorted({r["horizon"] for r in reports}):
        windows = [r for r in reports if r["horizon"] == horizon]
        price_windows = [r["priceErrorOnCommonRows"] for r in windows if r["priceErrorOnCommonRows"]["measured"]]
        by_rate = {}
        for rate in map(str, benchmark["benchmarkRates"]):
            by_rate[rate] = {}
            for outcome, table in windows[0]["counts"][rate].items():
                counts = {}
                for name in table:
                    total = Counter()
                    for window in windows:
                        total.update(window["counts"][rate][outcome][name])
                    counts[name] = {**total, "precision": total["hits"] / total["matchedCalls"] if total["matchedCalls"] else None,
                                    "recall": total["hits"] / total["winners"] if total["winners"] else None}
                if outcome == "fixedHurdle":
                    known = baseline["totals"][str(horizon)][rate]["healthyGrowingMatched"]["healthyGrowth"]
                    assert all(known[key] == value for key, value in counts[PRIMARY].items())
                elif rate == str(benchmark["benchmarkRates"][0]):
                    known = baseline["realizedIndexComparison"]["totals"][str(horizon)][outcome]["healthyGrowingMatched"]["healthyGrowth"]
                    assert all(known[key] == value for key, value in counts[PRIMARY].items())
                by_rate[rate][outcome] = counts
        price_scores = {name: {
            "meanAbsoluteErrorPp": statistics.fmean(w["scores"][name]["meanAbsoluteErrorPp"] for w in price_windows),
            "rootMeanSquaredErrorPp": math.sqrt(statistics.fmean(w["scores"][name]["meanSquaredErrorPp"] for w in price_windows)),
        } for name in price_windows[0]["scores"]} if price_windows else {}
        totals[str(horizon)] = {"windowCount": len(windows), "calls": by_rate,
                               "priceErrorOnCommonRows": {"windows": len(price_windows),
                                                          "measured": sum(w["measured"] for w in price_windows), "scores": price_scores}}
    return {"role": rules["role"], "registrationSha256": book["registrationSha256"], "forecastSha256": forecast_sha,
            "marketRegistrationSha256": HASH(VALIDATION["MARKET_REGISTRATION"].read_bytes()),
            "totals": totals, "windows": reports}


def upcoming(forecast_file):
    rules = registration()
    book = READ(forecast_file)
    benchmark = READ(VALIDATION["CALLS"]["REGISTRATION"])
    review = READ(RESEARCH / "fair-value-december-2021-forward-review-freeze.json")
    day, h = review["formation"], review["upcomingValidation"]["horizon"]
    rows = [row for row in book["cohorts"][day] if row["eligible"]]
    methods = [PRIMARY, *rules["methods"]]
    calls = {}
    for rate in benchmark["benchmarkRates"]:
        classified = classify_calls(rows, rules["methods"], h, rate, benchmark["minimumDiscount"])
        calls[str(rate)] = {name: [r["ticker"] for r in classified if name in r["calledBy"]] for name in methods}
    return {"formation": day, "horizon": h, "originalForecastSha256": review["objects"]["forecast.json"],
            "scheduledCloseUtc": review["upcomingValidation"]["scheduledCloseUtc"], "eligible": len(rows), "calls": calls}


def forward(path, day, horizon, terminal, original_sha, baseline, marks, market_file, market_source):
    rules = registration()
    receipt = READ(RECEIPT)
    key = receipt["forward"]
    close = datetime.fromisoformat(key["scheduledCloseUtc"])
    assert (day, horizon, terminal, original_sha) == (key["formation"], key["horizon"], close.date().isoformat(), key["originalForecastSha256"])
    assert datetime.fromisoformat(receipt["frozenAtUtc"]) < close < datetime.now(close.tzinfo)
    assert HASH(path.read_bytes()) == receipt["forecastSha256"]
    book = READ(path)
    assert book["registrationSha256"] == receipt["registrationSha256"] == HASH(REGISTRATION.read_bytes())
    roster = book["cohorts"][day]
    VALIDATION["NORMAL"]["verify_roster"](roster, baseline, horizon)
    rows = [{**r, "actual": marks[r["ticker"]]} for r in roster if r["eligible"]]
    assert len(rows) == key["eligible"]
    market_ratio = VALIDATION["forward_market_factor"](market_file, market_source, day, terminal)
    benchmark = READ(VALIDATION["CALLS"]["REGISTRATION"])
    counts, calls = {}, {}
    for rate in benchmark["benchmarkRates"]:
        counts[str(rate)], calls[str(rate)] = measures(rows, rules["methods"], horizon, rate, benchmark["minimumDiscount"], market_ratio)
        for method, names in key["calls"][str(rate)].items():
            assert names == [r["ticker"] for r in calls[str(rate)] if method in r["calledBy"]]
    return {"forecastSha256": receipt["forecastSha256"], "horizon": horizon, "terminal": terminal,
            "eligible": len(rows), "counts": counts, "calls": calls,
            "priceErrorOnCommonRows": errors(rows, horizon, (*BASE, *rules["methods"]))}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    f = modes.add_parser("freeze")
    for name in ("directory", "cash_file", "facts_directory", "shortlist"):
        f.add_argument(name, type=Path)
    s = modes.add_parser("score")
    s.add_argument("forecast_file", type=Path)
    s.add_argument("forecast_sha")
    s.add_argument("directory", type=Path)
    s.add_argument("market_file", type=Path)
    args = parser.parse_args()
    result = (freeze(args.directory, args.cash_file, args.facts_directory, args.shortlist) if args.mode == "freeze"
              else evaluate(args.forecast_file, args.forecast_sha, args.directory, args.market_file))
    print(json.dumps(result, indent=2))
