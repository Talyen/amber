"""Replay the earnings forecasts with formation-time valuation information."""

import argparse
import itertools
import json
import math
import runpy
import statistics
from pathlib import Path
from typing import NamedTuple

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research" / "valuation"
REGISTRATION = RESEARCH / "fair-value-priced-growth-registration.json"
EARNINGS = runpy.run_path(str(ROOT / "scripts/valuation-research-earnings-power.py"))
FIVE_YEAR = runpy.run_path(str(ROOT / "scripts/valuation-research-september-2021-score.py"))
READ, HASH = EARNINGS["parse"], EARNINGS["digest"]


class Terms(NamedTuple):
    revenueWeight: float
    marginWeight: float
    annualPersistence: float
    annualLogThreshold: float
    valuationWeight: float


def weighted_median(positions):
    ranked = sorted(positions)
    halfway = sum(weight for _, weight in ranked) / 2
    cumulative = 0
    for value, weight in ranked:
        cumulative += weight
        if cumulative >= halfway:
            return value
    raise ValueError("The valuation reference needs positive formation weights.")


def formation_rows(roster, center, weight_field, margin_floor):
    multiples = {}
    for row in roster:
        if row["facts"] is None:
            continue
        fiscal = row["facts"]["current"]
        operating_income = max(fiscal["operatingIncome"], fiscal["revenue"] * margin_floor)
        earnings_rate = operating_income * 365.2425 / fiscal["days"]
        multiples[row["issuerId"]] = (math.log(row[weight_field] / earnings_rate), row[weight_field])
    typical = weighted_median(multiples.values())
    rows = []
    for row in roster:
        multiple = multiples.get(row["issuerId"])
        relative = (multiple[0] - typical) if multiple else 0
        signals = row["signals"]
        rows.append({"issuerId": row["issuerId"], "ticker": row["ticker"], "price": row["formationClose"],
                     "weight": row[weight_field], "logMultiplePremium": relative,
                     "relativeRevenueGrowth": signals["revenueGrowth"] - center["revenueGrowth"] if signals else 0,
                     "relativeMarginGrowth": signals["marginGrowth"] - center["marginGrowth"] if signals else 0})
    return rows


def panels(earlier, later_marks, five_year):
    registration = READ(REGISTRATION)
    margin = registration["minimumOperatingMargin"]
    forecast_path = earlier / "forecasts.json"
    facts_archive = READ(RESEARCH / "fair-value-earnings-power-archive.json")
    assert HASH(forecast_path.read_bytes()) == facts_archive["objects"]["forecasts.json"]
    forecast = READ(forecast_path)
    path = earlier / "windows.json"
    data = READ(path)["windows"]
    assert HASH(path.read_bytes()) == forecast["rosterPacketSha256"]
    assert len(data) == len(forecast["formations"])

    for pair, original in zip(data, forecast["formations"]):
        day = pair["formation"]
        assert day == original["formation"]
        if day == "2023-09-29":
            marks = EARNINGS["later_marks"](pair["roster"], later_marks)
        else:
            marks = {row["issuerId"]: row["observed"] for row in pair["roster"]}
        rows = formation_rows(original["issuers"], original["center"], "marketCap", margin)
        yield {"date": day, "horizon": pair["horizon"], "rows": rows, "observed": marks, "weightBasis": "equity capitalization"}

    path = five_year / "forecast.json"
    frozen = READ(RESEARCH / "fair-value-september-2021-five-year-freeze.json")
    assert HASH(path.read_bytes()) == frozen["forecastSha256"]
    old = READ(RESEARCH / "fair-value-september-2021-five-year-score.json")
    value = READ(path)
    outcome_dir = five_year / "outcome"
    for name, source in old["sources"].items():
        assert HASH((outcome_dir / name).read_bytes()) == source["sha256"], name
    funds = [FIVE_YEAR["READER"]["fund_marks"](outcome_dir / name, filer, series, value["terminal"])
             for name, (filer, series, _) in FIVE_YEAR["READER"]["SOURCES"].items()]
    marks = {row["issuerId"]: FIVE_YEAR["nominal_terminal"](row, funds, outcome_dir, value["formation"], value["terminal"])[0]
             for row in value["included"]}
    assert len([p for p in marks.values() if p is not None]) == old["matched"]["issuers"]
    rows = formation_rows(value["included"], value["center"], "spyHoldingValue", margin)
    yield {"date": value["formation"], "horizon": 5, "rows": rows, "observed": marks, "weightBasis": "SPY original holding value"}


def factor(row, h, terms, approach):
    score = max(0, terms.revenueWeight * row["relativeRevenueGrowth"] +
                terms.marginWeight * row["relativeMarginGrowth"] - terms.annualLogThreshold)
    growth = score * sum(terms.annualPersistence ** year for year in range(h))
    premium = terms.valuationWeight * max(-2, min(2, row["logMultiplePremium"]))
    adjusted = max(0, growth - max(0, premium)) if approach == "growthHurdle" else growth - premium
    return math.exp(adjusted)


def signed_errors(sample, terms, approach, base=0.1):
    h = sample["horizon"]
    compound = (1 + base) ** h
    errors = []
    for row in sample["rows"]:
        actual = sample["observed"].get(row["issuerId"])
        if actual is None:
            continue
        adjustment = factor(row, h, terms, approach)
        error = 100 * (compound * adjustment - actual / row["price"])
        errors.append((row, error, adjustment != 1))
    return errors


def summarize(pairs):
    weight = sum(row["weight"] for row, _, _ in pairs)
    return {"issuers": len(pairs), "changed": sum(changed for _, _, changed in pairs),
            "maePp": sum(row["weight"] * abs(residual) for row, residual, _ in pairs) / weight,
            "rmsePp": math.sqrt(sum(row["weight"] * residual ** 2 for row, residual, _ in pairs) / weight),
            "signedErrorPp": sum(row["weight"] * residual for row, residual, _ in pairs) / weight}


def controls():
    screen = READ(RESEARCH / "fair-value-earnings-expansion-screen.json")
    keys = ("revenueWeight", "marginWeight", "annualPersistence", "annualLogThreshold")
    revenue = tuple(screen["revenueOnlySelectedOnEarlierFour"]["settings"][key] for key in keys)
    combined = tuple(screen["selectedOnEarlierFour"]["settings"][key] for key in keys)
    return {
        "fixed8": (Terms(0, 0, 0, 0, 0), "growthHurdle", 0.08),
        "fixed10": (Terms(0, 0, 0, 0, 0), "growthHurdle", 0.10),
        "revenueExpansion": (Terms(*revenue, 0), "growthHurdle", 0.10),
        "earningsExpansion": (Terms(*combined, 0), "growthHurdle", 0.10),
        "fixedGrowthHurdle": (Terms(*revenue, 0.25), "growthHurdle", 0.10),
    }


def fit(samples, approach):
    weights = (0, 0.25, 0.50, 0.75, 1)
    persistence = (0, 0.25, 0.50, 0.75, 0.875)
    thresholds = (0.1, 0.15, 0.2, 0.225, 0.25)
    premiums = (0.05, 0.125, 0.25, 0.375, 0.5)
    def loss(terms):
        errors = []
        for sample in samples:
            pairs = signed_errors(sample, terms, approach)
            cap = sum(row["weight"] for row, _, _ in pairs)
            errors.append(sum(row["weight"] * abs(residual) for row, residual, _ in pairs) / cap)
        return statistics.fmean(errors)

    grid = [Terms(r, 0, fade, floor, weight) for r, fade, floor, weight in itertools.product(weights, persistence, thresholds, premiums)]
    return min(grid, key=lambda row: (loss(row), row)), len(grid)


def research(earlier, later, five_year):
    samples = list(panels(earlier, later, five_year))
    registration = READ(REGISTRATION)
    fit_days = set(registration["fitFormations"])
    fitted = [row for row in samples if row["date"] in fit_days]
    assert {row["date"] for row in fitted} == fit_days
    assert {row["date"] for row in samples} == fit_days | set(registration["additionalFormations"])
    models = controls()
    settings_tested = 0
    for approach in ("growthHurdle", "partialRerating"):
        terms, count = fit(fitted, approach)
        models[approach] = (terms, approach, registration["baseGrowth"])
        settings_tested += count
    threshold, _, base = models["growthHurdle"]
    models["sameGrowthWithoutValuation"] = (threshold._replace(valuationWeight=0), "growthHurdle", base)

    reports, forecasts = [], []
    for sample in sorted(samples, key=lambda p: p["date"]):
        results, prices = {}, []
        for name, (terms, approach, annual) in models.items():
            pairs = signed_errors(sample, terms, approach, annual)
            largest = max(pairs, key=lambda p: p[0]["weight"])[0]["issuerId"]
            results[name] = {
                "all": summarize(pairs), "withoutLargest": summarize([p for p in pairs if p[0]["issuerId"] != largest]),
                "withoutNvidiaAlphabetTesla": summarize([p for p in pairs if p[0]["ticker"] not in {"NVDA", "GOOGL", "TSLA"}]),
            }
        for row in sample["rows"]:
            estimates = {name: {str(h): row["price"] * (1 + annual) ** h * factor(row, h, terms, approach)
                                for h in (3, 5, 7)} for name, (terms, approach, annual) in models.items()}
            prices.append({"ticker": row["ticker"], "issuerId": row["issuerId"], "price": row["price"],
                           "logMultiplePremium": row["logMultiplePremium"], "forecasts": estimates})
        reports.append({"formation": sample["date"], "horizon": sample["horizon"], "fitted": sample["date"] in fit_days,
                        "weightBasis": sample["weightBasis"], "scores": results,
                        "selectedCases": [{**row, "observed": sample["observed"].get(row["issuerId"])}
                                          for row in prices if row["ticker"] in {"NVDA", "GOOGL", "TSLA"}]})
        forecasts.append({"formation": sample["date"], "rows": prices})

    def average(group, selected):
        return {name: {key: statistics.fmean(row["scores"][name][group][key] for row in selected)
                       for key in ("maePp", "rmsePp", "signedErrorPp")} for name in models}

    parameters = {name: {"assumedAnnualGrowth": annual, "approach": approach, **terms._asdict()}
                  for name, (terms, approach, annual) in models.items()}
    result = {"role": "priced-growth-development-comparison", "registrationSha256": HASH(REGISTRATION.read_bytes()),
              "settingsTested": settings_tested, "models": parameters,
              "equalDate": {group: average(group, reports) for group in ("all", "withoutLargest", "withoutNvidiaAlphabetTesla")},
              "fittedDates": average("all", [row for row in reports if row["fitted"]]),
              "additionalDates": average("all", [row for row in reports if not row["fitted"]]),
              "fiveYearDates": average("all", [row for row in reports if row["horizon"] == 5]),
              "formations": reports, "limitation": "Retrospective development. The two additional windows were omitted from fitting but informed model design. Nominal prices exclude interim dividends. Only one formation uses investable index weights in place of capitalization. No verified seven-year outcomes."}
    return result, {"role": "priced-growth-development-forecasts", "registrationSha256": result["registrationSha256"],
                    "models": parameters, "formations": forecasts}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("earlier", type=Path)
    cli.add_argument("later", type=Path)
    cli.add_argument("five_year", type=Path)
    cli.add_argument("--forecasts", type=Path)
    args = cli.parse_args()
    report, forecasts = research(args.earlier, args.later, args.five_year)
    if args.forecasts:
        args.forecasts.write_text(json.dumps(forecasts, indent=2) + "\n")
    print(json.dumps(report, indent=2))
