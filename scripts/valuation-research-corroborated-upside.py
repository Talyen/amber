"""Test whether operating valuation families can justify lifting the blend's upside cap."""

import argparse
import json
import math
from pathlib import Path
import runpy


HERE = Path(__file__).resolve().parent
FAMILY = runpy.run_path(str(HERE / "valuation-research-valuation-family.py"))
STYLE, RANKING, RESEARCH, HASH, READ = (FAMILY[key] for key in ("STYLE", "RANKING", "RESEARCH", "HASH", "READ"))
VERIFIED = FAMILY["RANGES"]["verified"]
REGISTRATION = RESEARCH / "fair-value-corroborated-upside-registration.json"
CAPPED, RELEASED, SUPPORTED = FAMILY["CAPPED"], "positiveCapReleased", "corroboratedUpside"
METHODS = (CAPPED, RELEASED, SUPPORTED, "fixed8", "fixed10")


def price_variants(forecasts, quote, families, cap):
    lead, growth = (forecasts[name] for name in ("upsideProtected", "growthAtReasonablePrice"))
    if lead is None:
        return None
    adjustment = cap["growthWeight"] * ((growth if growth is not None else lead) - lead)
    limit = cap["adjustmentCapAsShareOfFormationPrice"] * quote
    capped = lead + max(-limit, min(limit, adjustment))
    uncapped = max(capped, lead + adjustment)
    external = FAMILY["estimates"](forecasts | {CAPPED: capped}, families)["families"]
    supporting = {name: external[name] for name in ("ownerCash", "reinvestment") if external.get(name, 0) > capped}
    supported = max(capped, min(uncapped, max(supporting.values(), default=capped)))
    return {CAPPED: capped, RELEASED: uncapped, SUPPORTED: supported}, supporting if supported > capped else {}


def advancement(report, ranking):
    errors = report["error"]
    candidate, baseline = errors[SUPPORTED], errors[CAPPED]
    without = report["withoutLargestEachDate"]
    picks = ranking["methods"]
    return {"lowerMae": candidate["maePp"] < baseline["maePp"],
            "lowerRmse": candidate["rmsePp"] < baseline["rmsePp"],
            "lowerMaeWithoutLargest": without[SUPPORTED]["maePp"] < without[CAPPED]["maePp"],
            "advantageUnderMissingPriceBounds": report["maeDifferenceVsCappedBounds"][SUPPORTED][1] < 0,
            "sameSizeHitsKept": picks[SUPPORTED]["hits"] >= picks[CAPPED]["hits"],
            "lowerMaeThanUnconditionalRelease": candidate["maePp"] < errors[RELEASED]["maePp"]}


def development(windows, families, cap, ranking_rules):
    cuts = {}
    for cutoff in families["capitalizationCuts"]:
        groups, movements = {}, []
        for cohort, rows in windows.items():
            groups[cohort] = []
            for row in rows:
                if row["weight"] < cutoff:
                    continue
                variants = price_variants(row["forecasts"], row["price"], families, cap)
                assert variants is not None, "Missing the lead forecast in the registered cohort."
                values, support = variants
                assert math.isclose(row["forecasts"][CAPPED], values[CAPPED], rel_tol=1e-12)
                groups[cohort].append(row | {"forecasts": row["forecasts"] | values})
                if values[RELEASED] > values[CAPPED]:
                    movements.append({"cohort": cohort, "ticker": row["name"], "issuerId": row["issuerId"],
                                      "price": row["price"], "observed": row["observed"], "forecasts": values,
                                      "supportingFamilies": support})
        rate, discount = families["referenceRate"], families["discount"]
        stats = STYLE["report_methods"](groups, METHODS, rate, discount)
        ranking = RANKING["compare"](groups, [CAPPED, RELEASED, SUPPORTED], 5, rate, discount, ranking_rules)
        cuts[str(cutoff)] = {"comparison": stats, "equalSizeShortlists": ranking, "affectedByCap": movements,
                             "advancement": advancement(stats, ranking)}
    return cuts


def current(snapshot, families, cap):
    report = {}
    for horizon in ("3", "5", "7"):
        calls = {name: [] for name in (CAPPED, RELEASED, SUPPORTED)}
        movements, unavailable = [], []
        for row in snapshot["companies"]:
            if not row["healthyGrowth"]:
                continue
            context = row["horizons"][horizon]
            forecasts = {name: values["horizonPrice"] for name, values in context["forecasts"].items()}
            forecasts["fixed10"] = context["fixedQuotePaths"][str(families["referenceRate"])]
            variants = price_variants(forecasts, row["formationPrice"], families, cap)
            if variants is None:
                unavailable.append(row["ticker"])
                continue
            values, support = variants
            threshold = forecasts["fixed10"] / (1 - families["discount"])
            for method in calls:
                if values[method] >= threshold:
                    calls[method].append(row["ticker"])
            if values[RELEASED] > values[CAPPED]:
                movements.append({"ticker": row["ticker"], "forecasts": values, "supportingFamilies": support})
        report[horizon] = {"calls": calls, "affectedByCap": movements, "missingLeadForecasts": unavailable}
    return {"formation": snapshot["formation"], "horizons": report}


def analyze(outcomes, forecast_path):
    rules = READ(REGISTRATION)
    inputs = {name: VERIFIED(RESEARCH / name, digest) for name, digest in rules["inputs"].items()}
    style = inputs["fair-value-broad-adaptive-style-registration.json"]
    forecast_pin = inputs["fair-value-broad-adaptive-style-receipt.json"]["objects"]["style-forecasts.json"]
    forecast = VERIFIED(forecast_path, forecast_pin)
    assert forecast["registrationSha256"] == rules["inputs"]["fair-value-broad-adaptive-style-registration.json"]
    families = inputs["fair-value-valuation-family-registration.json"]
    cap = inputs["fair-value-capped-transfer-registration.json"]["candidates"][CAPPED]
    rank_rules = inputs["fair-value-shortlist-ranking-registration.json"]
    cuts = development(STYLE["join_outcomes"](outcomes, forecast, style), families, cap, rank_rules)
    return {"role": rules["role"], "registrationSha256": HASH(REGISTRATION.read_bytes()),
            "forecastSha256": forecast_pin, "capitalizationCuts": cuts,
            "passesDevelopmentGate": all(all(cut["advancement"].values()) for cut in cuts.values()),
            "datedSensitivity": current(inputs["company-decisions-2026-12-01-expanded.json"], families, cap)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("outcomes", type=Path)
    parser.add_argument("forecasts", type=Path)
    args = parser.parse_args()
    print(json.dumps(analyze(args.outcomes, args.forecasts), indent=2, sort_keys=True, allow_nan=False))
