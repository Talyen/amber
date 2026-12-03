"""Show the assumptions needed to sustain the dated company shortlist."""

from hashlib import sha256
import math
from pathlib import Path
import runpy


HERE = Path(__file__).resolve().parent
RESEARCH = HERE.parent / "research" / "valuation"
HURDLE = runpy.run_path(str(HERE / "valuation-research-operating-hurdle.py"))
SNAPSHOT_JSON = runpy.run_path(str(HERE / "valuation-research-company-decision.py"))["snapshot_json"]
INPUTS = {
    "company-decisions-2026-12-01-expanded.json": "99d70950ff33a0500bfc052c6d3be41f321a85471f2b8f4b3caaf0ba8746b836",
    "fair-value-capped-transfer-registration.json": "8733842e1a5c904ee9da70e592c843e7af5ccb6946fb9ae16beef31f76ab4bcc",
    "fair-value-durable-earnings-registration.json": "a9950c0081930aeb4279945ad2f083ad621a2b6a62e9cb2bd79986231f724686",
    "fair-value-shortlist-stress-registration.json": "7871df648b5e069c0839e514c3cc69cb71ec4f71ce194028b19deb982fca39c9",
}


def at_exit_multiple(quote, break_even_multiple, exit_multiple, dilution):
    margin_ratio = break_even_multiple / exit_multiple
    ceiling = quote / margin_ratio
    return {"requiredMarginAsRatioOfHistorical": margin_ratio, "entryCeilingAtHistoricalMargin": ceiling,
            "requiredMarginRatioWithDilution": margin_ratio * dilution, "entryCeilingWithDilution": ceiling / dilution}


def company_assumptions(snapshot, cap, fade, stress):
    index = {company["ticker"]: company for company in snapshot["companies"]}
    companies = HURDLE["implied_hurdles"](snapshot, cap, fade, include_all_healthy=True)
    for company in companies:
        periods = index[company["ticker"]]["horizons"]
        for horizon, results in company["horizons"].items():
            years = int(horizon)
            dilution = (1 + stress["additionalAnnualDilution"]) ** years
            underwriting = periods[horizon]["underwriting"]
            multiples = {case: underwriting[case]["operatingEarningsMultiple"]
                         for case in ("noMultipleExpansion", "compressedExitMultiple")}
            compressed = results["compressedOperatingEarningsMultiple"]
            if not math.isclose(compressed, multiples["noMultipleExpansion"] * stress["exitMultipleCompression"]):
                raise ValueError("The scenario compression disagrees with the dated underwriting.")
            growth_paths = {"filedGrowth": compressed * results["requiredMarginRelativeToHistoricalAtFiledGrowth"],
                            "fadingGrowth": compressed * results["requiredMarginRelativeToHistoricalWithSalesFade"]}
            results["cases"] = {
                path: {
                    "breakEvenExitMultipleAtHistoricalMargin": break_even_multiple,
                    "breakEvenExitMultipleWithDilution": break_even_multiple * dilution,
                    "atExitMultiple": {
                        case: at_exit_multiple(company["formationPrice"], break_even_multiple, multiple, dilution)
                        for case, multiple in multiples.items()
                    },
                } for path, break_even_multiple in growth_paths.items()
            }
    return companies


if __name__ == "__main__":
    snapshot, cap, fade, stress = (HURDLE["read"](RESEARCH / name, digest) for name, digest in INPUTS.items())
    rule = stress["combinedValuationStress"]
    report = {"formation": snapshot["formation"], "inputs": INPUTS,
              "role": "Operating sensitivity for the dated healthy-growth universe",
              "scriptSha256": sha256(Path(__file__).read_bytes()).hexdigest(),
              "referenceRate": snapshot["benchmarkRates"][0], "discount": snapshot["discount"],
              "longRunSalesGrowth": fade["longRunSalesGrowth"], "salesHalfLifeYears": fade["salesHalfLifeYears"],
              "additionalAnnualDilution": rule["additionalAnnualDilution"]}
    companies = company_assumptions(snapshot, cap["candidates"]["equalBlendCappedAt40Pct"], fade, rule)
    print(SNAPSHOT_JSON(report | {"companies": companies}))
