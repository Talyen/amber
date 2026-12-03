"""Show the earnings and valuation assumptions behind the frozen company shortlist."""

import argparse
from datetime import date
from hashlib import sha256
import json
from pathlib import Path
import statistics

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research" / "valuation"
REGISTRATION = RESEARCH / "fair-value-shortlist-underwriting-registration.json"
SHORTLIST = RESEARCH / "fair-value-current-stock-screen-2026-11-30-scorecard.json"


def read(path):
    return json.loads(path.read_bytes())


def hash_file(path):
    return sha256(path.read_bytes()).hexdigest()


def annual_rates(history, count):
    result = []
    if len(history) < count or any(not {"start", "sales", "op"} <= y.keys() for y in history[:count]):
        return []
    for year in history[:count]:
        start, end = (date.fromisoformat(year[k]) for k in ("start", "end"))
        days = (end - start).days + 1
        assert 345 <= days <= 385 and year["sales"] > 0
        result.append({"periodEnd": year["end"], "accession": year["accession"], "filed": year["filed"],
                       "revenue": year["sales"] * 365.2425 / days,
                       "operatingIncome": year["op"] * 365.2425 / days,
                       "margin": year["op"] / year["sales"], "reportedAcquisitionCash": year.get("acquisitions")})
    assert all(345 <= (date.fromisoformat(a["periodEnd"]) - date.fromisoformat(b["periodEnd"])).days <= 385
               for a, b in zip(result, result[1:]))
    return result


def cagr(start, end, years):
    assert start > 0 and end > 0 and years > 0
    return (end / start) ** (1 / years) - 1


def price_case(multiple, price, modeled_price, hurdle, normalized_income, sales, margin, shares, growth, horizon, threshold):
    earnings_at_hurdle = hurdle / multiple
    scenario_revenue = sales * (1 + growth) ** horizon
    scenario_operating_income = scenario_revenue * margin
    sensitivity_price = multiple * scenario_operating_income / shares
    return {
        "operatingEarningsMultiple": multiple,
        "requiredOperatingEarningsPerShareAtHurdle": earnings_at_hurdle,
        "requiredAnnualOperatingEarningsGrowthAtHurdle": cagr(normalized_income / shares, earnings_at_hurdle, horizon),
        "requiredAnnualOperatingEarningsGrowthForPublishedTarget": cagr(normalized_income / shares, modeled_price / multiple, horizon),
        "requiredTerminalRevenueAtNormalizedMargin": earnings_at_hurdle * shares / margin,
        "requiredAnnualRevenueGrowthAtNormalizedMargin": cagr(sales, earnings_at_hurdle * shares / margin, horizon),
        "requiredOperatingMarginAtReportedSalesGrowth": earnings_at_hurdle * shares / scenario_revenue,
        "sensitivityValueFromReportedSalesGrowth": sensitivity_price,
        "discountUsingReportedSalesGrowth": 1 - hurdle * (1 - threshold) / sensitivity_price,
        "quoteThresholdFor20PctDiscount": price * sensitivity_price / hurdle,
        "clearsDiscountAtReportedSalesGrowth": sensitivity_price >= hurdle,
    }


def operating_scenarios(row, midpoint, reference):
    primary = "growthAtReasonablePrice"
    shares = row["shareEvidence"]["current"]
    price = row["price"]
    assert shares > 0
    annual = annual_rates(row["annualRecords"], 3)
    assert annual and min(p["operatingIncome"] for p in annual) > 0
    extended = annual_rates(row["annualRecords"], 6)
    normalized_ebit = statistics.median(p["operatingIncome"] for p in annual)
    margin = statistics.median(p["margin"] for p in annual)
    months = (date.fromisoformat(annual[0]["periodEnd"]) - date.fromisoformat(annual[-1]["periodEnd"])).days / 365.2425
    sales_growth = cagr(annual[-1]["revenue"], annual[0]["revenue"], months)
    ebit_growth = cagr(annual[-1]["operatingIncome"], annual[0]["operatingIncome"], months)
    extended_growth = None
    extended_margin = None
    if extended:
        years = (date.fromisoformat(extended[0]["periodEnd"]) - date.fromisoformat(extended[-1]["periodEnd"])).days / 365.2425
        extended_growth = cagr(extended[-1]["revenue"], extended[0]["revenue"], years)
        extended_margin = statistics.median(p["margin"] for p in extended)
    latest = row["facts"]["current"]
    current_sales = latest["revenue"] * 365.2425 / latest["days"]
    model_ebit_per_share = price / row["currentMultiple"]
    normalized_multiple = price * shares / normalized_ebit
    model_multiple = (row["currentMultiple"] * midpoint) ** 0.5
    cap = min(row["currentMultiple"], model_multiple)
    multiples = {"currentQuoteMultiple": row["currentMultiple"], "publishedModelExitMultiple": model_multiple,
                 "noMultipleExpansion": cap, "compressedExitMultiple": cap * reference["compression"]}
    economic = row["operatingEconomics"]
    net_debt = economic["latestBalance"]["netDebt"] if economic and "latestBalance" in economic else None
    horizon_result = {}
    for h in reference["horizons"]:
        forecasts = row["forecasts"][str(h)]
        modeled_price = forecasts[primary]
        hurdle = forecasts["fixed10"] / (1 - reference["threshold"])
        results = {name: price_case(multiple, price, modeled_price, hurdle, normalized_ebit, current_sales,
                                    margin, shares, sales_growth, h, reference["threshold"])
                   for name, multiple in multiples.items()}
        if extended_margin is not None and extended_margin > 0:
            results["fiveYearGrowthCompressedExit"] = price_case(multiples["compressedExitMultiple"], price, modeled_price, hurdle,
                                                                normalized_ebit, current_sales, extended_margin, shares,
                                                                extended_growth, h, reference["threshold"])
        if net_debt is not None:
            ev_today = (price * shares + net_debt)
            ev_multiple = ev_today / normalized_ebit
            if ev_multiple > 0:
                ev_needed = hurdle * shares + net_debt
                results["constantEnterpriseMultiple"] = {
                    "currentEnterpriseToNormalizedOperatingEarnings": ev_multiple,
                    "requiredAnnualOperatingEarningsGrowthAtHurdle": cagr(normalized_ebit, ev_needed / ev_multiple, h),
                    "knownBookNetDebtHeldConstant": net_debt,
                }
        horizon_result[str(h)] = {"publishedValue": modeled_price, "priceHurdleFor20PctDiscount": hurdle, "exitCases": results}
    annual_margin_drop = annual[0]["margin"] - margin
    result = {"annualRecordsNewestFirst": extended or annual, "currentDilutedShares": shares,
            "annualizedReportedRevenueBase": current_sales, "medianAnnualOperatingMargin": margin,
            "latestAnnualOperatingMarginMinusMedian": annual_margin_drop,
            "medianAnnualOperatingEarningsPerCurrentShare": normalized_ebit / shares,
            "publishedRecentOperatingEarningsPerShareBase": model_ebit_per_share,
            "currentPriceToNormalizedOperatingEarnings": normalized_multiple,
            "historicalAnnualRevenueGrowth": sales_growth, "historicalAnnualOperatingIncomeGrowth": ebit_growth,
            "historicalFiveYearRevenueGrowth": extended_growth, "sixAnnualMedianOperatingMargin": extended_margin}
    return result, horizon_result, net_debt


def company(row, card, midpoint, reference):
    assert row["price"] == card["price"]
    result, horizons, net_debt = operating_scenarios(row, midpoint, reference)
    return {"ticker": card["ticker"], "issuerId": card["issuerId"], "issuerName": card["name"], "price": row["price"],
            "originalFiling": card["originalFiling"], **result,
            "modelGrowthSignalCapped": card["growthBoundNote"] is not None, "horizons": horizons,
            "disclosures": {"reportedLeverageEvidence": card["health"], "currentNetDebt": net_debt}}


def underwriting(frozen_file):
    rules = read(REGISTRATION)
    for name, expected in rules["inputs"].items():
        assert hash_file(RESEARCH / name) == expected, name
    shortlist = read(SHORTLIST)
    assert hash_file(frozen_file) == shortlist["archivedObjects"]["final-screen.json"]
    frozen = read(frozen_file)
    assert frozen["formation"] == shortlist["formation"]
    reference = {"horizons": [3, 5, 7], "threshold": read(RESEARCH / "fair-value-undervaluation-registration.json")["minimumDiscount"],
                 "compression": 0.8}
    inputs = {r["issuerId"]: r for r in frozen["book"]["rows"]}
    companies = [company(inputs[card["issuerId"]], card, frozen["book"]["medianMultiple"], reference)
                 for card in shortlist["screen"]["shortlist"]]
    compare = {}
    for h in reference["horizons"]:
        compare[str(h)] = {case: [row["ticker"] for row in companies
                                 if row["horizons"][str(h)]["exitCases"].get(case, {}).get("clearsDiscountAtReportedSalesGrowth")]
                           for case in ("noMultipleExpansion", "compressedExitMultiple", "fiveYearGrowthCompressedExit")}
    return {"role": rules["role"], "registrationSha256": hash_file(REGISTRATION),
            "sourceForecastSha256": hash_file(frozen_file), "formation": frozen["formation"],
            "scope": "Underwriting sensitivities on previously published stock calls. No new selection or return results.",
            "fixedMultipleCompression": reference["compression"],
            "threshold": reference["threshold"], "coverage": len(companies),
            "clearsHurdleAtReportedSalesGrowth": compare, "companies": companies}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("frozen_screen", type=Path)
    print(json.dumps(underwriting(parser.parse_args().frozen_screen), indent=2))
