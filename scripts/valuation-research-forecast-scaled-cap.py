"""Compare the same growth overlay with different units for the valuation cap."""
import argparse
import json
import math
from pathlib import Path
import runpy
from statistics import fmean

HERE = Path(__file__).resolve().parent
STYLE = runpy.run_path(str(HERE / "valuation-research-broad-adaptive-style.py"))
RANK = runpy.run_path(str(HERE / "valuation-research-shortlist-ranking.py"))
RESEARCH, HASH, ENGINE = (STYLE[key] for key in ("RESEARCH", "HASH", "ENGINE"))
VERIFIED = STYLE["RANGES"]["verified"]
REGISTER = RESEARCH / "fair-value-forecast-scaled-cap-registration.json"
LEAD, GROWTH = "upsideProtected", "growthAtReasonablePrice"
EXISTING, FORECAST, BENCHMARK, UNCAPPED = ("equalBlendCappedAt40Pct", "forecastScaledCap", "benchmarkScaledCap", "uncappedBlend")
METHODS = (EXISTING, FORECAST, BENCHMARK, UNCAPPED, LEAD, "fixed8", "fixed10")


def estimates(lead, growth, starting_price, reference, years, blend):
    shift = blend["growthWeight"] * (growth - lead)
    fraction = blend["adjustmentCapAsShareOfFormationPrice"]
    def capped(limit):
        return lead + max(-limit, min(limit, shift))
    return {EXISTING: capped(fraction * starting_price), FORECAST: capped(fraction * lead),
            BENCHMARK: capped(fraction * reference), UNCAPPED: lead + shift,
            LEAD: lead, "fixed8": starting_price * 1.08 ** years, "fixed10": starting_price * 1.10 ** years}


def report(panel, blend, base, rank):
    years, discount, rate = panel["horizon"], base["minimumDiscount"], base["benchmarkRates"][0]
    windows = {}
    for window in panel["formations"]:
        resolved = []
        for row in window["rows"]:
            values = row["forecasts"]
            predictions = estimates(values[LEAD], values[GROWTH], 1, values["fixed10"], years, blend)
            assert math.isclose(predictions[EXISTING], values[EXISTING], rel_tol=1e-12)
            assert all(math.isclose(predictions[m], values[m], rel_tol=1e-12) for m in ("fixed8", "fixed10"))
            resolved.append({"issuerId": row["id"], "name": row["id"], "weight": row["weight"], "price": 1,
                             "forecasts": predictions, "observed": row["actual"], "indexRatio": window["indexRatio"]})
        windows[window["formation"]] = resolved
    outcomes = STYLE["report_methods"](windows, METHODS, rate, discount, years)
    same_size = RANK["compare"](windows, METHODS, years, rate, discount, rank)
    bounds = [ENGINE["date_loss_bounds"]({
        "paired": [row for row in rows if row["observed"] is not None],
        "unresolved": [row for row in rows if row["observed"] is None],
    }, FORECAST, BENCHMARK)["maePp"] for rows in windows.values()]
    rows = [row for group in windows.values() for row in group]
    threshold = (1 + rate) ** years / (1 - discount)
    extra = [row for row in rows if row["forecasts"][EXISTING] < threshold <= row["forecasts"][FORECAST]]
    lost = [row for row in rows if row["forecasts"][FORECAST] < threshold <= row["forecasts"][EXISTING]]
    def call_outcomes(calls):
        verified = [row for row in calls if row["observed"] is not None]
        return {"calls": len(calls), "verified": len(verified),
                "majorWinners": sum(row["observed"] > row["indexRatio"] / (1 - discount) for row in verified)}

    return {"eligible": len(rows), "matched": same_size["verifiedOutcomes"], "observedMajorWinners": same_size["observedWinners"],
            "priceError": outcomes["error"],
            "maeWithoutLargestEachDate": {method: item["maePp"] for method, item in outcomes["withoutLargestEachDate"].items()},
            "forecastScaledMaeDifferenceBounds": {EXISTING: outcomes["maeDifferenceVsCappedBounds"][FORECAST],
                BENCHMARK: [fmean(bound[side] for bound in bounds) for side in (0, 1)]},
            "sameSize": {"picksPerMethod": same_size["picksPerMethod"], "methods": {
                method: {key: score[key] for key in ("hits", "unresolved", "extraHitBounds")}
                for method, score in same_size["methods"].items()}},
            "extraCalls": call_outcomes(extra), "lostCalls": call_outcomes(lost),
            "loweredPrices": sum(row["forecasts"][FORECAST] < row["forecasts"][EXISTING] for row in rows),
            "raisedPrices": sum(row["forecasts"][FORECAST] > row["forecasts"][EXISTING] for row in rows)}


def dated(snapshot, blend):
    rate, discount = snapshot["benchmarkRates"][0], snapshot["discount"]
    results = {}
    for years in (3, 5, 7):
        screen = {method: set() for method in (EXISTING, FORECAST, BENCHMARK)}
        for company in snapshot["companies"]:
            if not company["healthyGrowth"] or company["marketCapitalizationProxy"] < 100e9:
                continue
            values = company["horizons"][str(years)]["forecasts"]
            lead, growth = (values[m]["horizonPrice"] for m in (LEAD, GROWTH))
            if lead is None or growth is None:
                continue
            price = company["formationPrice"]
            reference = price * (1 + rate) ** years
            forecast = estimates(lead, growth, price, reference, years, blend)
            for method, selected in screen.items():
                if forecast[method] >= reference / (1 - discount):
                    selected.add(company["ticker"])
        results[years] = {"calls": {method: len(calls) for method, calls in screen.items()},
                          "additionalForecastScaledCalls": sorted(screen[FORECAST] - screen[EXISTING]),
                          "lostForecastScaledCalls": sorted(screen[EXISTING] - screen[FORECAST])}
    return {"formation": snapshot["formation"], "review": results}


def run(path):
    rules = json.loads(REGISTER.read_bytes())
    inputs = {name: VERIFIED(RESEARCH / name, digest) for name, digest in rules["inputs"].items()}
    digest = inputs["fair-value-company-sweep-receipt.json"]["objects"]["panels.json"]
    panels = VERIFIED(path, digest)["panels"]
    baseline = inputs["fair-value-undervaluation-registration.json"]
    rank = inputs["fair-value-shortlist-ranking-registration.json"]
    blend = inputs["fair-value-capped-transfer-registration.json"]["candidates"][EXISTING]
    reports = {name: report(panels[name], blend, baseline, rank) for name in rules["comparisonPanels"]}
    modern = reports["modernFiveYear"]
    scores = modern["priceError"]
    hits = modern["sameSize"]["methods"]
    wins = all(scores[FORECAST][key] < scores[control][key]
               for key in ("maePp", "rmsePp") for control in (EXISTING, BENCHMARK))
    trimmed = modern["maeWithoutLargestEachDate"]
    trims = all(trimmed[FORECAST] < trimmed[control] for control in (EXISTING, BENCHMARK))
    bound = max(span[1] for span in modern["forecastScaledMaeDifferenceBounds"].values())
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "developmentPackSha256": digest, "reports": reports,
            "advanceCandidate": wins and trims and bound < 0 and hits[FORECAST]["hits"] >= hits[EXISTING]["hits"],
            "datedIllustration": dated(inputs["company-decisions-2026-12-01-coverage-extension.json"], blend)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("panels", type=Path)
    print(json.dumps(run(parser.parse_args().panels), indent=2, sort_keys=True, allow_nan=False))
