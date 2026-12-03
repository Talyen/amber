"""Measure operating-earnings hurdles underlying the registered company valuations."""

import argparse
from collections import Counter
from hashlib import sha256
import json
import math
from pathlib import Path
import runpy
from statistics import fmean


HERE = Path(__file__).resolve().parent
RESEARCH = HERE.parent / "research" / "valuation"
REGISTER = RESEARCH / "fair-value-operating-hurdle-registration.json"
MARKET = runpy.run_path(str(HERE / "valuation-research-shortlist-validation.py"))["market_closes"]


def read(path, pin=None):
    raw = path.read_bytes()
    if pin and sha256(raw).hexdigest() != pin:
        raise ValueError(f"Changed valuation input {path.name}")
    return json.loads(raw)


def historical(earnings, indices, style, capitalization, discount):
    specs = {entry["formation"]: (name, entry["files"]["sp500.csv"]) for name, entry in style["cohorts"].items()}
    cohorts = []
    for window in earnings["windows"]:
        formation, terminal = (window[field] for field in ("formation", "terminal"))
        name, pin = specs[formation]
        path = indices / name / "sp500.csv"
        if sha256(path.read_bytes()).hexdigest() != pin:
            raise ValueError(f"Changed registered benchmark for {formation}")
        index = MARKET(path)
        hurdle = index[terminal] / index[formation] / (1 - discount)
        rows = []
        for row in window["rows"]:
            if row["weight"] < capitalization:
                continue
            earnings_ratio = row["actualOperatingEps"] / row["startingOperatingEps"]
            price_ratio = row["terminalPrice"] / row["initialPrice"]
            multiple_change = price_ratio / earnings_ratio
            price_cleared = price_ratio > hurdle
            earnings_cleared = earnings_ratio > hurdle
            if price_cleared:
                classification = "price-and-earnings" if earnings_cleared else "price-only"
            else:
                classification = "earnings-only" if earnings_cleared else "neither"
            rows.append({field: row[field] for field in ("ticker", "issuerId", "weight")} |
                        {"operatingEarningsRatio": earnings_ratio, "priceRatio": price_ratio,
                         "multipleChange": multiple_change, "classification": classification})
        weight = sum(row["weight"] for row in rows)
        missing = [row for row in window["withheld"] if row["weight"] >= capitalization]
        cohorts.append({"formation": formation, "terminal": terminal, "requiredGrowthFactor": hurdle,
                        "verified": len(rows), "eligible": len(rows) + len(missing),
                        "verifiedWeightShare": weight / (weight + sum(row["weight"] for row in missing)),
                        "counts": dict(Counter(row["classification"] for row in rows)),
                        "capitalShares": {category: sum(row["weight"] for row in rows if row["classification"] == category) / weight
                                          for category in ("price-and-earnings", "price-only", "earnings-only", "neither")},
                        "companies": rows})
    totals = Counter()
    for cohort in cohorts:
        totals.update(cohort["counts"])
    categories = ("price-and-earnings", "price-only", "earnings-only", "neither")
    average_capital = {category: fmean(cohort["capitalShares"][category] for cohort in cohorts)
                       for category in categories}
    winner_capital = average_capital["price-and-earnings"] + average_capital["price-only"]
    return {"formations": cohorts, "counts": dict(totals), "matched": sum(cohort["verified"] for cohort in cohorts),
            "eligible": sum(cohort["eligible"] for cohort in cohorts),
            "equalFormationWeightedMatchedCapitalShares": average_capital,
            "matchedWinnerCapitalShareRequiringMultipleExpansion":
                average_capital["price-only"] / winner_capital if winner_capital else None}


def implied_hurdles(snapshot, cap, fade, *, include_all_healthy=False):
    discount, reference = snapshot["discount"], snapshot["benchmarkRates"][0]
    mature_growth, decay = math.log1p(fade["longRunSalesGrowth"]), 0.5 ** (1 / fade["salesHalfLifeYears"])
    candidates = []
    for company in sorted(snapshot["companies"], key=lambda row: -row["marketCapitalizationProxy"]):
        if not company["healthyGrowth"]:
            continue
        quote = company["formationPrice"]
        period = company["horizons"]["5"]["forecasts"]
        lead = period["upsideProtected"]["horizonPrice"]
        growth = period["growthAtReasonablePrice"]["horizonPrice"]
        limit = quote * cap["adjustmentCapAsShareOfFormationPrice"]
        if lead is None or growth is None:
            continue
        capped = lead + max(-limit, min(limit, cap["growthWeight"] * (growth - lead)))
        in_shortlist = capped * (1 - discount) / (1 + reference) ** 5 >= quote
        if not in_shortlist and not include_all_healthy:
            continue
        scenarios = {}
        for horizon, values in sorted(company["horizons"].items(), key=lambda item: int(item[0])):
            case = values["underwriting"].get("fiveYearGrowthCompressedExit")
            if not case:
                continue
            years = int(horizon)
            sales = company["annualizedRevenueBase"]
            discount_sales = case["requiredTerminalRevenueAtNormalizedMargin"]
            margin_ratio = quote / case["quoteThresholdFor20PctDiscount"]
            required = math.log(discount_sales / sales)
            filed = (required - math.log(margin_ratio)) / years
            assert math.isclose(filed, math.log1p(case["requiredAnnualRevenueGrowthAtNormalizedMargin"])
                                - math.log(margin_ratio) / years)
            faded = mature_growth * years + (filed - mature_growth) * sum(decay ** year for year in range(years))
            scenarios[horizon] = {
                "compressedOperatingEarningsMultiple": case["operatingEarningsMultiple"],
                "requiredSalesGrowthAtReference": math.expm1((required + math.log1p(-discount)) / years),
                "requiredSalesGrowthAtDiscount": math.expm1(required / years),
                "reportedFiveYearSalesGrowth": math.expm1(filed),
                "requiredMarginRelativeToHistoricalAtFiledGrowth": margin_ratio,
                "requiredMarginRelativeToHistoricalWithSalesFade": math.exp(required - faded),
            }
        candidates.append({field: company[field] for field in ("ticker", "formationPrice", "marketCapitalizationProxy")} |
                          {"sourceTier": company.get("sourceTier", "periodic-filing"), "horizons": scenarios})
        if include_all_healthy:
            candidates[-1]["fiveYearBaseShortlist"] = in_shortlist
    return candidates


def analyze(earnings_path, index_directory):
    rules = read(REGISTER)
    inputs = {name: read(RESEARCH / name, pin) for name, pin in rules["inputs"].items()}
    source = inputs["fair-value-broad-earnings-errors-receipt.json"]
    earnings = read(earnings_path, source["objects"]["earnings-score.json"])
    snapshot = inputs[rules["snapshot"]]
    registration = read(RESEARCH / "fair-value-broad-earnings-errors-registration.json", source["registrationSha256"])
    cap = inputs["fair-value-capped-transfer-registration.json"]["candidates"]["equalBlendCappedAt40Pct"]
    fade = inputs["fair-value-durable-earnings-registration.json"]
    style = inputs["fair-value-broad-adaptive-style-registration.json"]
    return {"formation": snapshot["formation"], "registrationSha256": sha256(REGISTER.read_bytes()).hexdigest(),
            "historical": historical(earnings, index_directory, style, registration["primaryCapitalizationThreshold"],
                                     snapshot["discount"]),
            "currentShortlist": implied_hurdles(snapshot, cap, fade)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("earnings_score", type=Path)
    parser.add_argument("index_directory", type=Path)
    args = parser.parse_args()
    print(json.dumps(analyze(args.earnings_score, args.index_directory), sort_keys=True, indent=2, allow_nan=False))
