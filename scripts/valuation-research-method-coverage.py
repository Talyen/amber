"""Measure which major outperformers any existing valuation method could identify."""

import argparse
from collections import Counter
from datetime import datetime
import json
import math
from pathlib import Path
import runpy

HERE = Path(__file__).resolve().parent
FAMILIES = runpy.run_path(str(HERE / "valuation-research-valuation-family.py"))
STYLE, RANKING, RANGES, READ, HASH, RESEARCH = (
    FAMILIES[key] for key in ("STYLE", "RANKING", "RANGES", "READ", "HASH", "RESEARCH"))
CAPPED = FAMILIES["CAPPED"]
LEAD, GROWTH, ANY = "upsideProtected", "growthAtReasonablePrice", "anyEconomicForecast"
REGISTER = RESEARCH / "fair-value-method-coverage-registration.json"


def plan():
    rules = READ(REGISTER)
    inputs = {name: RANGES["verified"](RESEARCH / name, digest) for name, digest in rules["inputs"].items()}
    family = inputs["fair-value-valuation-family-registration.json"]
    definitions = {"lead": [LEAD], **family["families"]}
    return rules, inputs, definitions, family["capitalizationCuts"]


def available_forecasts(point, definitions):
    return {family: [value for method in methods
                     if (value := point.get(method)) is not None and math.isfinite(value) and value >= 0]
            for family, methods in definitions.items()}


def analyze(windows, horizon, definitions, capitalization, rate, discount, ranking_rules):
    cutoff = (1 + rate) ** horizon / (1 - discount)
    results = {}
    for cap in capitalization:
        prepared, examples = {}, []
        coverage, counts = Counter(), Counter()
        for day, rows in windows.items():
            prepared[day] = []
            for row in rows:
                if row["weight"] < cap:
                    continue
                point = row["forecasts"]
                families = available_forecasts(point, definitions)
                envelope = max(value for values in families.values() for value in values)
                comparison = row | {"forecasts": point | {ANY: envelope}}
                prepared[day].append(comparison)
                hurdle = row["price"] * cutoff
                supporting = [family for family, values in families.items() if any(v >= hurdle for v in values)]
                assert (envelope >= hurdle) == bool(supporting)
                assert point[CAPPED] < hurdle or bool(supporting), "The capped blend exceeds its underlying call ceiling."
                coverage.update(family for family, values in families.items() if values)
                counts["cappedCalls"] += point[CAPPED] >= hurdle
                counts["anyMethodCalls"] += bool(supporting)
                observed = row["observed"]
                if observed is None:
                    counts["cappedUnresolvedCalls"] += point[CAPPED] >= hurdle
                    counts["anyMethodUnresolvedCalls"] += bool(supporting)
                    continue
                if observed <= row["price"] * row["indexRatio"] / (1 - discount):
                    continue
                counts["verifiedWinners"] += 1
                if point[CAPPED] >= hurdle:
                    classification = "calledByCappedBlend"
                elif {"lead", "earnings"}.intersection(supporting):
                    classification = "recoverableByLeadOrGrowth"
                elif supporting:
                    classification = "recoverableOnlyByCashOrReinvestment"
                else:
                    classification = "belowHurdleForAllAvailableMethods"
                counts[classification] += 1
                examples.append({"formation": day, "name": row["name"], "issuerId": row["issuerId"],
                                 "classification": classification, "supportingFamilies": supporting,
                                 "availableFamilies": [family for family, values in families.items() if values],
                                 "bestEntryRelativeToQuote": envelope / hurdle})
        methods = [CAPPED, ANY]
        results[str(cap)] = {"counts": dict(counts), "observationsWithFamily": dict(coverage), "verifiedWinners": examples,
                             "capitalWeightedCalls": STYLE["ENGINE"]["capital_weighted_calls"](
                                 list(prepared.values()), methods, horizon, rate, discount),
                             "equalSizeShortlists": RANKING["compare"](prepared, methods, horizon, rate, discount, ranking_rules)
                             if cap == ranking_rules["minimumCapitalization"] else None}
    return results


def compare(windows, horizon, inputs, definitions, capitalization):
    ref = inputs["fair-value-undervaluation-registration.json"]
    return analyze(windows, horizon, definitions, capitalization, ref["benchmarkRates"][0], ref["minimumDiscount"],
                   inputs["fair-value-shortlist-ranking-registration.json"])


def current(snapshot, policy, definitions, capitalization):
    decision = {}
    for horizon in (3, 5, 7):
        active = []
        for row in snapshot["companies"]:
            if not row["healthyGrowth"]:
                continue
            quote = row["formationPrice"]
            projection = row["horizons"][str(horizon)]
            point = {name: v["horizonPrice"] for name, v in projection["forecasts"].items()}
            lead, growth = point[LEAD], point[GROWTH]
            cap = quote * policy["adjustmentCapAsShareOfFormationPrice"]
            delta = 0 if growth is None else policy["growthWeight"] * (growth - lead)
            capped = lead + max(-cap, min(cap, delta))
            hurdle = projection["fixedQuotePaths"][str(snapshot["benchmarkRates"][0])] / (1 - snapshot["discount"])
            available = available_forecasts(point, definitions)
            supporters = [family for family, values in available.items() if any(v >= hurdle for v in values)]
            assert capped < hurdle or bool(supporters)
            active.append((row, capped >= hurdle, supporters))
        decision[horizon] = {str(cap): {
            "eligible": sum(r["marketCapitalizationProxy"] >= cap for r, _, _ in active),
            "cappedCalls": sorted(r["ticker"] for r, called, _ in active if r["marketCapitalizationProxy"] >= cap and called),
            "anyMethodCalls": {r["ticker"]: support for r, _, support in active
                               if r["marketCapitalizationProxy"] >= cap and support},
        } for cap in capitalization}
    return {"formation": snapshot["formation"], "horizons": decision}


def score(folder, forecast):
    _, inputs, definitions, capitalization = plan()
    receipt = inputs["fair-value-broad-adaptive-style-receipt.json"]
    prior = inputs["fair-value-broad-adaptive-style-registration.json"]
    data = RANGES["verified"](forecast, receipt["objects"]["style-forecasts.json"])
    assert data["registrationSha256"] == receipt["registrationSha256"]
    observed = STYLE["join_outcomes"](folder, data, prior)
    windows = {prior["cohorts"][name]["formation"]: rows for name, rows in observed.items()}
    cap = inputs["fair-value-capped-transfer-registration.json"]["candidates"][CAPPED]
    return {"registrationSha256": HASH(REGISTER.read_bytes()),
            "developmentFiveYear": compare(windows, 5, inputs, definitions, capitalization),
            "datedScreen": current(inputs["company-decisions-2026-12-01.json"], cap, definitions, capitalization)}


def forward_inputs(close):
    rules, inputs, definitions, capitalization = plan()
    assert datetime.fromisoformat(rules["registeredAtUtc"]) < datetime.fromisoformat(close)
    return inputs, definitions, capitalization


def preflight(rows, horizon, close):
    inputs, definitions, capitalization = forward_inputs(close)
    ref = inputs["fair-value-undervaluation-registration.json"]
    ratio = (1 + ref["benchmarkRates"][0]) ** horizon / (1 - ref["minimumDiscount"])
    results = {}
    for cap in capitalization:
        counts = Counter(eligible=0, cappedCalls=0, anyMethodCalls=0)
        for row in rows:
            if row["weight"] < cap:
                continue
            point = row["forecasts"]
            hurdle = row["price"] * ratio
            calls = any(value >= hurdle for values in available_forecasts(point, definitions).values() for value in values)
            assert point[CAPPED] < hurdle or calls
            counts["eligible"] += 1
            counts["cappedCalls"] += point[CAPPED] >= hurdle
            counts["anyMethodCalls"] += calls
        results[str(cap)] = dict(counts)
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "forecastCalls": results}


def forward(formation, rows, horizon, close):
    inputs, definitions, capitalization = forward_inputs(close)
    return {"registrationSha256": HASH(REGISTER.read_bytes()),
            "comparisons": compare({formation: rows}, horizon, inputs, definitions, capitalization)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    parser.add_argument("forecast", type=Path)
    args = parser.parse_args()
    print(json.dumps(score(args.folder, args.forecast), indent=2, sort_keys=True, allow_nan=False))
