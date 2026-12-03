"""Separate the market outlook and capitalization effects from company-specific forecasts."""

import argparse
import json
from pathlib import Path
import runpy
from statistics import fmean

HERE = Path(__file__).resolve().parent
STYLE = runpy.run_path(str(HERE / "valuation-research-broad-adaptive-style.py"))
RANK = runpy.run_path(str(HERE / "valuation-research-shortlist-ranking.py"))
RESEARCH, HASH, ENGINE = (STYLE[key] for key in ("RESEARCH", "HASH", "ENGINE"))
VERIFIED = STYLE["RANGES"]["verified"]
REGISTER = RESEARCH / "fair-value-company-assignment-registration.json"


def mean(rows, value):
    return sum(row["weight"] * value(row) for row in rows) / sum(row["weight"] for row in rows)


def make_windows(panel, models, large_count):
    windows = {}
    for formation in panel["formations"]:
        original = sorted(formation["rows"], key=lambda r: (-r["weight"], r["id"]))
        assert len({row["id"] for row in original}) == len(original)
        levels = {m: mean(original, lambda row: row["forecasts"][m]) for m in models}
        prepared = {}
        for size, group in (("largest", original[:large_count]), ("rest", original[large_count:])):
            if not group:
                continue
            averages = {m: mean(group, lambda row: row["forecasts"][m]) for m in models}
            prepared[size] = [
                {"issuerId": r["id"], "name": r["id"], "weight": r["weight"], "price": 1,
                 "observed": r["actual"], "indexRatio": formation["indexRatio"], "forecasts": r["forecasts"]
                 | {f"{m}FormationMean": levels[m] for m in models} | {f"{m}SizeGroupMean": averages[m] for m in models}}
                for r in group
            ]
        windows[formation["formation"]] = prepared
    return windows


def expected_assignment_error(matched, group, method):
    def expectation(row, loss):
        actual = row["observed"]
        return mean(group, lambda source: loss(100 * (source["forecasts"][method] - actual)))

    return {"maePp": mean(matched, lambda row: expectation(row, abs)),
            "msePp2": mean(matched, lambda row: expectation(row, lambda error: error ** 2)),
            "biasPp": mean(matched, lambda row: expectation(row, float))}


def price_scores(windows, models):
    deterministic = ("fixed10", *(key for m in models for key in (m, f"{m}FormationMean", f"{m}SizeGroupMean")))
    paired_losses, bounds = [], {m: [] for m in models}
    observed = 0
    capital = []
    for groups in windows.values():
        eligible = [row for group in groups.values() for row in group]
        kept = [row for row in eligible if row["observed"] is not None]
        unresolved = [row for row in eligible if row["observed"] is None]
        capital.append(sum(row["weight"] for row in kept) / sum(row["weight"] for row in eligible))
        pairs = {"paired": kept, "unresolved": unresolved}
        for method in models:
            bounds[method].append(ENGINE["date_loss_bounds"](pairs, method, f"{method}SizeGroupMean")["maePp"])
        if not kept:
            continue
        observed += len(kept)
        deterministic_losses = ENGINE["losses"](kept, deterministic)
        assignments = {}
        for method in models:
            data = []
            for group in groups.values():
                matched = [row for row in group if row["observed"] is not None]
                if matched:
                    data.append({"weight": sum(row["weight"] for row in matched),
                                 **expected_assignment_error(matched, group, method)})
            assignments[f"{method}Reassigned"] = {metric: mean(data, lambda row: row[metric])
                                                      for metric in ("maePp", "msePp2", "biasPp")}
        paired_losses.append(deterministic_losses | assignments)
    methods = (*deterministic, *(f"{m}Reassigned" for m in models))
    return {"observed": observed, "dates": len(windows), "datesWithOutcomes": len(paired_losses),
            "matchedCapitalShare": fmean(capital), "error": ENGINE["pool"](paired_losses, methods) if paired_losses else {},
            "maeDifferenceVsSizeGroupMeanBounds": {m: [fmean(span[i] for span in values) for i in (0, 1)]
                                                   for m, values in bounds.items()}}


def shortlist_scores(windows, models, horizon, rate, discount, rank):
    flat = {date: [row for rows in groups.values() for row in rows] for date, groups in windows.items()}
    selections = RANK["compare"](flat, models, horizon, rate, discount, rank, include_issuer_picks=True)
    reference, size = rank["referenceMethod"], rank["sizeControl"]
    names = (*models, size, "randomWithinSizeGroup")

    def report(view):
        scores = {name: {"picks": 0, "knownWinners": 0, "unresolved": 0, "winnerCapital": 0} for name in names}
        denominator = 0
        for date, groups in windows.items():
            included = groups.values() if view == "all" else [groups[view]]
            picks = {name: set(ids) for name, ids in selections["formations"][date]["pickIssuerIds"].items()}
            date_weight = sum(row["weight"] for group in included for row in group)
            for group in included:
                ids = {r["issuerId"] for r in group}
                weights = {r["issuerId"]: r["weight"] / date_weight for r in group}
                unresolved = {r["issuerId"] for r in group if r["observed"] is None}
                winners = {r["issuerId"] for r in group if r["issuerId"] not in unresolved
                           and r["observed"] > r["indexRatio"] / (1 - discount)}
                denominator += sum(weights[key] for key in sorted(winners))
                for name, selected in picks.items():
                    called = selected & ids
                    scores[name]["picks"] += len(called)
                    scores[name]["unresolved"] += len(called & unresolved)
                    scores[name]["knownWinners"] += len(called & winners)
                    scores[name]["winnerCapital"] += sum(weights[key] for key in sorted(called & winners))
                budget = len(picks[reference] & ids)
                probability = budget / len(group)
                chance = scores["randomWithinSizeGroup"]
                chance["picks"] += budget
                chance["unresolved"] += probability * len(unresolved)
                chance["knownWinners"] += probability * len(winners)
                chance["winnerCapital"] += probability * sum(weights[key] for key in sorted(winners))
        for result in scores.values():
            result["matchedCapitalRecall"] = result.pop("winnerCapital") / denominator if denominator else None
        return scores

    return {name: report(name) for name in ("all", "largest")}


def run(pack):
    rules = json.loads(REGISTER.read_bytes())
    inputs = {name: VERIFIED(RESEARCH / name, pin) for name, pin in rules["inputs"].items()}
    digest = inputs["fair-value-company-sweep-receipt.json"]["objects"]["panels.json"]
    panels = VERIFIED(pack, digest)["panels"]
    base = inputs["fair-value-undervaluation-registration.json"]
    rank = inputs["fair-value-shortlist-ranking-registration.json"]
    rate, discount = base["benchmarkRates"][0], base["minimumDiscount"]
    models = rules["models"]
    report = {}
    for name, panel in panels.items():
        windows = make_windows(panel, models, rules["largeGroupSize"])
        views = {"all": windows, "largest": {d: {"largest": source["largest"]} for d, source in windows.items()}}
        report[name] = {"horizon": panel["horizon"], "price": {key: price_scores(w, models) for key, w in views.items()},
                        "shortlist": shortlist_scores(windows, models, panel["horizon"], rate, discount, rank)}
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "developmentPackSha256": digest, "panels": report}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("panel", type=Path)
    print(json.dumps(run(parser.parse_args().panel), indent=2, sort_keys=True, allow_nan=False))
