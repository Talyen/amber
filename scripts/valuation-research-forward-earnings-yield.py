"""Compare projected earnings yields with the existing company forecasts and rankings."""

import argparse
from collections import Counter
import json
import math
from pathlib import Path
import runpy
from statistics import median

HERE = Path(__file__).resolve().parent
STYLE = runpy.run_path(str(HERE / "valuation-research-broad-adaptive-style.py"))
RANK = runpy.run_path(str(HERE / "valuation-research-shortlist-ranking.py"))
RESEARCH, HASH = STYLE["RESEARCH"], STYLE["HASH"]
VERIFIED = STYLE["RANGES"]["verified"]
REGISTER = RESEARCH / "fair-value-forward-earnings-yield-registration.json"
GROWTH, CAPPED = "growthAtReasonablePrice", "equalBlendCappedAt40Pct"
FORWARD, TRAILING = "forwardEarningsYield", "startingEarningsYield"
PRICE_METHODS = (FORWARD, CAPPED, GROWTH, "upsideProtected", "fixed8", "fixed10")


def positive(*values):
    return all(isinstance(v, (int, float)) and math.isfinite(v) and v > 0 for v in values)


def entry_earnings(cohort):
    records = {row["issuerId"]: row for row in cohort["rows"].values()}
    assert len(records) == len(cohort["rows"]), "Require one archived share class per issuer"
    multiples = [row["price"] / row["startingOperatingEps"] for row in records.values()
                 if positive(row["price"], row["startingOperatingEps"])]
    return records, median(multiples), len(multiples)


def join(window, formation, horizon):
    archived, multiple, peer_count = formation
    resolved, excluded = [], Counter()
    for row in window["rows"]:
        record = archived.get(row["id"])
        if record is None:
            excluded["missingEarningsForecast"] += 1
            continue
        entry_eps, entry = record["startingOperatingEps"], record["price"]
        eps = record["horizons"][str(horizon)]["operatingEps"][GROWTH]
        forecasts = row["forecasts"]
        if not positive(entry_eps, eps, entry, record["exitMultiple"]):
            excluded["invalidEarningsInputs"] += 1
            continue
        implied_ratio = eps * record["exitMultiple"] / entry
        if not (math.isclose(implied_ratio, forecasts[GROWTH], rel_tol=1e-10)
                and math.isclose(record["weight"], row["weight"], rel_tol=1e-10)):
            excluded["nonmatchingForecastOrCapitalization"] += 1
            continue
        resolved.append({"issuerId": row["id"], "name": row["id"], "weight": row["weight"], "price": 1,
                         "forecasts": forecasts | {FORWARD: multiple * eps / entry, TRAILING: entry_eps / entry},
                         "observed": row["actual"], "indexRatio": window["indexRatio"]})
    assert resolved, window["formation"]
    capital = sum(row["weight"] for row in window["rows"])
    return resolved, {"originalEligibility": len(window["rows"]), "commonStartingMultiple": multiple,
                      "multipleSample": peer_count, "outsideJoin": dict(excluded),
                      "includedCapitalShare": sum(row["weight"] for row in resolved) / capital}


def report(panel, earnings, rules, base, rank):
    horizon, rate, discount = rules["horizon"], base["benchmarkRates"][0], base["minimumDiscount"]
    windows, coverage = {}, {}
    assert panel["horizon"] == horizon
    for window in panel["formations"]:
        date = window["formation"]
        if date in earnings:
            windows[date], coverage[date] = join(window, earnings[date], horizon)
    assert set(windows) == set(earnings)
    values = STYLE["report_methods"](windows, PRICE_METHODS, rate, discount, horizon)
    methods = (FORWARD, TRAILING, CAPPED, GROWTH, "upsideProtected")
    size = rank["sizeControl"]
    ranking = RANK["compare"](windows, methods, horizon, rate, discount, rank)
    threshold = (1 + rate) ** horizon / (1 - discount)
    all_rows = [row for rows in windows.values() for row in rows]
    calls = {}
    for method in PRICE_METHODS:
        picked = [r for r in all_rows if r["forecasts"][method] >= threshold]
        verified = [r for r in picked if r["observed"] is not None]
        calls[method] = {"calls": len(picked), "verified": len(verified), "majorWinners": sum(
            r["observed"] > r["indexRatio"] / (1 - discount) for r in verified)}
    error, trimmed = values["error"], values["withoutLargestEachDate"]
    bounds = values["maeDifferenceVsCappedBounds"][FORWARD]
    by_method = ranking["methods"]
    methods_out = (*methods, size)
    picks = {m: {key: by_method[m][key] for key in ("hits", "unresolved", "extraHitBounds", "matchedCapitalRecall")}
             for m in methods_out}
    beats_controls = all(error[FORWARD][key] < error[control][key]
                         for control in (CAPPED, GROWTH, "fixed10") for key in ("maePp", "rmsePp"))
    beats_trimmed = all(trimmed[FORWARD]["maePp"] < trimmed[control]["maePp"]
                        for control in (CAPPED, GROWTH, "fixed10"))
    ranks_better = (picks[FORWARD]["hits"] > max(picks[size]["hits"], picks[TRAILING]["hits"])
                    and picks[FORWARD]["hits"] >= picks[CAPPED]["hits"]
                    and (picks[FORWARD]["matchedCapitalRecall"] or 0) >= (picks[size]["matchedCapitalRecall"] or 0))
    return {"coverageByFormation": {d: coverage[d] | c for d, c in values["coverageByFormation"].items()},
            "observed": ranking["verifiedOutcomes"], "knownMajorWinners": ranking["observedWinners"],
            "priceError": error, "maeWithoutLargestEachDate": {m: trimmed[m]["maePp"] for m in PRICE_METHODS},
            "forwardYieldMaeDifferenceVsCappedBounds": bounds, "fixedDiscountCalls": calls,
            "sameSize": {"picksPerMethod": ranking["picksPerMethod"], "methods": picks},
            "priceGatePassed": beats_controls and beats_trimmed and bounds[1] < 0,
            "rankingGatePassed": ranks_better}


def run(earnings_file, prices_file):
    rules = json.loads(REGISTER.read_bytes())
    inputs = {name: VERIFIED(RESEARCH / name, digest) for name, digest in rules["inputs"].items()}
    earnings_hash = inputs["fair-value-broad-earnings-errors-receipt.json"]["objects"]["earnings-forecasts.json"]
    prices_hash = inputs["fair-value-company-sweep-receipt.json"]["objects"]["panels.json"]
    cohorts = VERIFIED(earnings_file, earnings_hash)["cohorts"]
    earnings = {date: entry_earnings(cohorts[date]) for date in rules["formations"]}
    prices = VERIFIED(prices_file, prices_hash)["panels"]
    base = inputs["fair-value-undervaluation-registration.json"]
    rank = inputs["fair-value-shortlist-ranking-registration.json"]
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "earningsSha256": earnings_hash, "pricesSha256": prices_hash,
            "reports": {name: report(prices[name], earnings, rules, base, rank) for name in rules["panels"]}}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("earnings", type=Path)
    parser.add_argument("prices", type=Path)
    args = parser.parse_args()
    print(json.dumps(run(args.earnings, args.prices), indent=2, sort_keys=True, allow_nan=False))
