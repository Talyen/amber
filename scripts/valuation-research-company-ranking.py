"""Audit the ability of frozen valuations to rank individual stock outcomes."""

import argparse
from collections import defaultdict
from datetime import datetime
from itertools import product
import json
import math
from pathlib import Path
import runpy
import statistics

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research/valuation"
REG = RESEARCH / "fair-value-company-ranking-registration.json"
RECEIPT = RESEARCH / "fair-value-company-ranking-receipt.json"
V = runpy.run_path(str(Path(__file__).with_name("valuation-research-shortlist-validation.py")))
I = runpy.run_path(str(Path(__file__).with_name("valuation-research-march-2020-interim-score.py")))
READ, HASH = V["READ"], V["HASH"]
BASE = V["PRIMARY"]
FACTORS = ("operatingEarningsYield", "reportedRevenueGrowth", "operatingReturnOnCapital")
BLEND = "valueGrowthAndReturnOnCapital"
STABILITY_MODELS = ("upsideProtected", BASE, "normalizedOwnerCash", BLEND)


def percentile(values):
    groups = defaultdict(list)
    for cik, value in values.items():
        groups[value].append(cik)
    denominator = max(1, len(values) - 1)
    count = 0
    ranks = {}
    for value in sorted(groups):
        members = groups[value]
        rank = (count + (len(members) - 1) / 2) / denominator
        ranks.update(dict.fromkeys(members, rank))
        count += len(members)
    return ranks


def add_factors(rows):
    factors = {}
    for row in rows:
        key = row["issuerId"]
        basis = row["operatingEconomics"]
        factors[key] = {"operatingEarningsYield": 1 / row["currentMultiple"] if row["currentMultiple"] else None,
                        "reportedRevenueGrowth": row["signals"]["revenueGrowth"] if row["signals"] else None,
                        "operatingReturnOnCapital": statistics.fmean(basis["returns"]) if basis else None, BLEND: None}
    common = {key: block for key, block in factors.items() if all(block[f] is not None for f in FACTORS)}
    ranks = [percentile({key: block[field] for key, block in common.items()}) for field in FACTORS]
    for key in common:
        factors[key][BLEND] = statistics.fmean(r[key] for r in ranks)
    return factors


def price_score(value, price):
    # Fixed-growth price controls are tied within a cohort. Rounding only
    # removes machine-level differences between equivalent growth factors.
    return round(value / price, 10) if value is not None else None


def freeze(data, cash, facts, prior, trailing_file):
    rules = READ(REG)
    receipt = READ(RESEARCH / "fair-value-shortlist-validation-scorecard.json")
    assert HASH(prior.read_bytes()) == receipt["forecastSha256"]
    earlier = READ(prior)["cohorts"]
    trailing_pin = READ(RESEARCH / "fair-value-trailing-earnings-receipt.json")["objects"]["forecast.json"]
    assert HASH(trailing_file.read_bytes()) == trailing_pin
    trailing_cohorts = READ(trailing_file)["cohorts"]
    result = {}
    for day, book, _, _ in V["prepare_formations"](data, cash, facts, READ(V["REGISTRATION"])):
        factor_inputs = add_factors(book["rows"])
        day_rows = []
        for row, baseline, trailing in zip(book["rows"], earlier[day], trailing_cohorts[day]["rows"], strict=True):
            identity = ("issuerId", "ticker", "securityId", "price", "weight")
            assert all(row[k] == baseline[k] == trailing[k] for k in identity)
            assert row["forecasts"] == baseline["forecasts"]
            scores = {}
            for h, values in row["forecasts"].items():
                quotes = {key: price_score(values[key], row["price"]) for key in rules["forecastModels"]}
                trailing_forecast = trailing["forecasts"][h]["trailingWithFallback"]
                scores[h] = {**quotes, **factor_inputs[row["issuerId"]],
                             "trailingEarningsValuation": price_score(trailing_forecast, row["price"])}
            day_rows.append({k: row[k] for k in identity} |
                            {"growing": baseline["excludedBeforeValuation"] is None,
                             "healthy": baseline["health"]["pass"], "forecasts": row["forecasts"], "scores": scores})
        result[day] = day_rows
    assert set(result) == set(earlier)
    return {"role": rules["role"], "registrationSha256": HASH(REG.read_bytes()), "cohorts": result,
            "sourceValuationSha256": receipt["forecastSha256"], "sourceTrailingSha256": trailing_pin}


def top_fraction(rows, key, fraction):
    groups = defaultdict(list)
    for row in rows:
        groups[row["scores"][key]].append(row)
    room = len(rows) * fraction
    selected = []
    for value in sorted(groups, reverse=True):
        group = groups[value]
        if room <= 1e-10:
            break
        share = min(1, room / len(group))
        selected.extend((r, share) for r in group)
        room -= len(group)
    return selected


def measure(model, eligible, horizon, market_ratio, threshold, top=1/3):
    available = [row for row in eligible if row["scores"][model] is not None]
    matched = [row for row in available if row["actual"] is not None]
    selected = top_fraction(available, model, top)
    def wins(row):
        return row["actual"] is not None and row["actual"] / row["price"] >= market_ratio * threshold

    winners = [row for row in matched if wins(row)]
    others = [row for row in matched if not wins(row)]
    pairs, credit, weighted_credit, weight = 0, 0.0, 0.0, 0.0
    for winning, other in product(winners, others):
        gain = winning["scores"][model] - other["scores"][model]
        earned = 1 if gain > 0 else 0.5 if gain == 0 else 0
        mass = winning["weight"] * other["weight"]
        pairs += 1
        credit += earned
        weight += mass
        weighted_credit += mass * earned
    selected_matched = sum(part for row, part in selected if row["actual"] is not None)
    hits = sum(part for row, part in selected if wins(row))
    return {"horizon": horizon, "eligible": len(eligible), "forecastable": len(available), "matched": len(matched),
            "distinctMatchedIssuers": sorted(r["issuerId"] for r in matched),
            "majorWinners": len(winners), "orderedPairs": pairs, "auc": credit / pairs if pairs else None,
            "capWeightedAuc": weighted_credit / weight if weight else None,
            "topThirdForecastable": sum(part for _, part in selected), "topThirdMatched": selected_matched,
            "topThirdWinners": hits, "topThirdHitRate": hits / selected_matched if selected_matched else None,
            "cohortBaseRate": len(winners) / len(matched) if matched else None}


def window_scores(rows, predictions, h, ratio, rules, benchmark=BASE):
    boundary = 1 + rules["benchmarkOutcomePremium"]
    results = {}
    for model in predictions:
        complete = [row for row in rows if row["scores"].get(model) is not None and row["scores"].get(benchmark) is not None]
        evaluated = measure(model, complete, h, ratio, boundary, rules["topFraction"])
        base = measure(benchmark, complete, h, ratio, boundary, rules["topFraction"])
        results[model] = {**evaluated, "eligible": len(rows), "comparison": benchmark,
                          "referenceAuc": base["auc"], "referenceCapWeightedAuc": base["capWeightedAuc"],
                          "referenceTopThirdEffectiveHits": base["topThirdWinners"],
                          "referenceTopThirdEffectiveObserved": base["topThirdMatched"]}
    return results


def summaries(windows, predictions):
    result = {}
    for name in predictions:
        cells = [window["scores"][name] for window in windows if name in window["scores"]]
        measurable = [row for row in cells if row["auc"] is not None]
        if not measurable:
            continue
        eligible, matched, hits, top = (sum(row[key] for row in cells)
                                        for key in ("eligible", "matched", "topThirdWinners", "topThirdMatched"))
        reference_top = sum(row["referenceTopThirdEffectiveObserved"] for row in cells)
        result[name] = {"eligibleObservations": eligible, "matchedObservations": matched,
                        "distinctMatchedIssuers": len({cik for row in cells for cik in row["distinctMatchedIssuers"]}),
                        "windowsWithPairs": len(measurable), "windowsAboveChance": sum(row["auc"] > 0.5 for row in measurable),
                        "meanAuc": statistics.fmean(row["auc"] for row in measurable),
                        "referenceAucSameStocks": statistics.fmean(row["referenceAuc"] for row in measurable),
                        "capWeightedAuc": statistics.fmean(row["capWeightedAuc"] for row in measurable),
                        "referenceCapWeightedAucSameStocks": statistics.fmean(row["referenceCapWeightedAuc"] for row in measurable),
                        "topThirdHitRate": hits / top if top else None,
                        "topThirdEffectiveHits": hits, "topThirdEffectiveObserved": top,
                        "referenceTopThirdHitRateSameStocks": sum(row["referenceTopThirdEffectiveHits"] for row in cells) / reference_top if reference_top else None,
                        "matchedBaseRate": sum(row["majorWinners"] for row in cells) / matched if matched else None}
    return result


def issuer_sensitivity(stability_windows, rules):
    sensitivity = {}
    for model in STABILITY_MODELS:
        issuers = sorted({r["issuerId"] for _, rows in stability_windows for r in rows
                          if r["scores"][model] is not None and r["actual"] is not None})
        measures = []
        for issuer in issuers:
            windows = [{"scores": window_scores([row for row in rows if row["issuerId"] != issuer], [model], 5, ratio, rules)}
                       for ratio, rows in stability_windows]
            value = summaries(windows, [model]).get(model)
            if value:
                measures.append({"removedIssuerId": issuer, "auc": value["meanAuc"], "usableWindows": value["windowsWithPairs"]})
        if measures:
            sensitivity[model] = {"lowest": min(measures, key=lambda r: r["auc"]), "highest": max(measures, key=lambda r: r["auc"])}
    return sensitivity


def shortlist_overlay(rows, horizon, fraction):
    reference = READ(V["CALLS"]["REGISTRATION"])
    multiplier = (1 + reference["benchmarkRates"][0]) ** horizon / (1 - reference["minimumDiscount"])
    ranked = [row for row in rows if row["scores"]["upsideProtected"] is not None and row["scores"][BASE] is not None]
    def flagged(row):
        return row["forecasts"][str(horizon)][BASE] >= row["price"] * multiplier

    original = [(r, 1.0) for r in ranked if flagged(r)]
    top = top_fraction(ranked, "upsideProtected", fraction)
    confirmed = [(r, share) for r, share in top if flagged(r)]
    return original, confirmed


def overlay_counts(windows, rules):
    outcome = 1 + rules["benchmarkOutcomePremium"]
    sums = {"base": {"calls": 0.0, "resolved": 0.0, "hits": 0.0},
            "topThirdConfirmation": {"calls": 0.0, "resolved": 0.0, "hits": 0.0}}
    for ratio, rows in windows:
        selections = shortlist_overlay(rows, 5, rules["topFraction"])
        for counts, selected in zip(sums.values(), selections, strict=True):
            counts["calls"] += sum(credit for _, credit in selected)
            counts["resolved"] += sum(credit for row, credit in selected if row["actual"] is not None)
            counts["hits"] += sum(credit for row, credit in selected if row["actual"] is not None
                                 and row["actual"] / row["price"] >= ratio * outcome)
    return sums


def upcoming(book_file):
    rules = READ(REG)
    forecast = READ(book_file)
    source = READ(RESEARCH / "fair-value-december-2021-forward-review-freeze.json")
    day = source["formation"]
    endpoint = source["upcomingValidation"]
    h = endpoint["horizon"]
    eligible = [{**r, "scores": r["scores"][str(h)]} for r in forecast["cohorts"][day] if r["healthy"] and r["growing"]]
    original, overlay = shortlist_overlay(eligible, h, rules["topFraction"])
    return {"role": "exploratory forward outcome comparison", "formation": day, "horizon": h,
            "scheduledCloseUtc": endpoint["scheduledCloseUtc"], "sourceForecastSha256": source["objects"]["forecast.json"],
            "eligible": len(eligible), "baseCalls": [row["ticker"] for row, _ in original],
            "leadRankConfirmation": [{"ticker": row["ticker"], "membership": share} for row, share in overlay]}


def forward(book_file, day, horizon, terminal, original_sha, baseline, marks, market_file, market_source):
    receipt = READ(RECEIPT)
    key = receipt["forward"]
    close = datetime.fromisoformat(key["scheduledCloseUtc"])
    assert (day, horizon, terminal, original_sha) == (key["formation"], key["horizon"], close.date().isoformat(), key["sourceForecastSha256"])
    assert datetime.fromisoformat(receipt["frozenAtUtc"]) <= datetime.fromisoformat(receipt["overlayRegisteredAtUtc"])
    assert datetime.fromisoformat(receipt["overlayRegisteredAtUtc"]) < close < datetime.now(close.tzinfo)
    assert HASH(book_file.read_bytes()) == receipt["forecastSha256"]
    book = READ(book_file)
    assert book["registrationSha256"] == receipt["registrationSha256"] == HASH(REG.read_bytes())
    assert upcoming(book_file) == key
    roster = book["cohorts"][day]
    V["NORMAL"]["verify_roster"](roster, baseline, horizon)
    rows = [{**r, "actual": marks[r["ticker"]], "scores": r["scores"][str(horizon)]}
            for r in roster if r["healthy"] and r["growing"]]
    rules = READ(REG)
    ratio = V["forward_market_factor"](market_file, market_source, day, terminal)
    return {"forecastSha256": receipt["forecastSha256"], "terminal": terminal, "horizon": horizon, "eligible": len(rows),
            "scores": window_scores(rows, rules["forecastModels"] + rules["individualSignals"], horizon, ratio, rules),
            "leadRankConfirmation": overlay_counts([(ratio, rows)], rules)}


def evaluate(book_path, pin, directory, current_index, older_index):
    assert HASH(book_path.read_bytes()) == pin
    book = READ(book_path)
    assert book["registrationSha256"] == HASH(REG.read_bytes())
    rules = READ(REG)
    predictions = rules["forecastModels"] + rules["individualSignals"]
    samples = V["EXPECTED"]["validation_inputs"](directory)[1]
    market = V["market_path"](current_index)
    windows = []
    stability_windows = []
    for (formation, horizon), (end, index_factor) in market.items():
        original = samples[formation, horizon]
        rows = book["cohorts"][formation]
        V["NORMAL"]["verify_roster"](rows, original["rows"], horizon)
        marks = {row["ticker"]: mark for row, mark in original["matched"]}
        for scope in ("healthyGrowing", "allGrowing"):
            eligible = [{**row, "actual": marks.get(row["ticker"]), "scores": row["scores"][str(horizon)]}
                        for row in rows if row["growing"] and (scope == "allGrowing" or row["healthy"])]
            if scope == "healthyGrowing" and horizon == 5:
                stability_windows.append((index_factor, eligible))
            windows.append({"scope": scope, "formation": formation, "terminal": end, "horizon": horizon,
                            "scores": window_scores(eligible, predictions, horizon, index_factor, rules)})

    # Original price-only replays may have comparable original shares without
    # the balance-sheet evidence required for the modern healthy-stock screen.
    legacy_index_pin = READ(RESEARCH / "fair-value-market-anchor-registration.json")["marketSources"]["^GSPC.json"]
    assert HASH(older_index.read_bytes()) == legacy_index_pin["sha256"]
    legacy_index, _ = I["CHART"]["chart_data"](older_index)
    old_windows = []
    for label, source in rules["historicEvidence"].items():
        source_path = RESEARCH / source["file"]
        assert HASH(source_path.read_bytes()) == source["sha256"]
        data = READ(source_path)
        formation = data["formation"]
        if label == "march2004":
            histories = [(w["horizon"], w["terminal"], w["rows"], BASE) for w in data["windows"]
                         if w["sample"] == "reportedSharesWithFallback"]
        elif label == "september2003FiveYear":
            histories = [(5, data["terminal"], [r for r in data["rows"] if (r["revenueGrowth"] or 0) > 0], "pricedGrowth")]
        else:
            histories = [(7, data["terminal"], data["paired"], "pricedGrowth")]
        for h, end, old_rows, control in histories:
            eligible = []
            for row in old_rows:
                if row["ticker"] == "GE":
                    continue
                price = row.get("price") or row["formationClose"]
                scores = {name: price_score(value, price) for name, value in row["forecasts"].items()
                          if name in {*rules["forecastModels"], "fixed10"}}
                eligible.append({**row, "price": price, "issuerId": row.get("issuerId", row["ticker"]), "scores": scores})
            methods = list(eligible[0]["scores"])
            market_factor = legacy_index[end] / legacy_index[formation]
            old_windows.append({"source": label, "formation": formation, "terminal": end, "horizon": h,
                                "scores": window_scores(eligible, methods, h, market_factor, rules, control)})

    totals = {}
    for group in ("healthyGrowing", "allGrowing"):
        totals[group] = {str(h): summaries([w for w in windows if w["scope"] == group and w["horizon"] == h], predictions)
                         for h in sorted({w["horizon"] for w in windows})}
    fit_days = READ(RESEARCH / "fair-value-operating-per-share-registration.json")["fitFormations"]
    outside_fit = [w for w in windows if w["scope"] == "healthyGrowing" and w["horizon"] == 5 and w["formation"] not in fit_days]
    sensitivity = {"omittedLeadFitFormations": fit_days, "outsideLeadFitFormations": summaries(outside_fit, STABILITY_MODELS),
                   "excludeOneIssuer": issuer_sensitivity(stability_windows, rules)}
    return {"role": rules["role"], "registrationSha256": book["registrationSha256"], "forecastSha256": pin,
            "totals": totals, "modernFiveYearSensitivity": sensitivity, "modernWindows": windows, "olderWindows": old_windows,
            "exploratoryLeadRankConfirmation": overlay_counts(stability_windows, rules)}


def rank_screen(evidence, watchlist, rules):
    rows = evidence["book"]["rows"]
    factor_inputs = add_factors(rows)
    qualified = [r for r in rows if r["screenHealth"]["pass"] and r["signals"] is not None and r["signals"]["revenueGrowth"] > 0]
    ranking = {}
    for method in STABILITY_MODELS:
        eligible = []
        for r in qualified:
            estimates = r["forecasts"]["5"]
            score = (factor_inputs[r["issuerId"]][BLEND] if method == BLEND else price_score(estimates[method], r["price"]))
            if score is not None:
                eligible.append({"ticker": r["ticker"], "score": score, "onWatchlist": r["ticker"] in watchlist})
        ranked = sorted(eligible, key=lambda r: (-r["score"], r["ticker"]))
        threshold = ranked[math.ceil(len(ranked) * rules["topFraction"]) - 1]["score"] if ranked else None
        selected = [r for r in ranked if r["score"] >= threshold] if ranked else []
        ranking[method] = {"available": len(ranked), "highestThird": selected,
                           "watchlistOverlap": [r["ticker"] for r in selected if r["onWatchlist"]]}
    return {"formation": evidence["formation"], "healthyGrowingIssuers": len(qualified),
            "watchlist": watchlist, "fiveYearRanking": ranking}


def live(screen_file):
    rules = READ(REG)
    prior = READ(RESEARCH / "fair-value-current-stock-screen-2026-11-30-scorecard.json")
    assert HASH(screen_file.read_bytes()) == prior["archivedObjects"]["final-screen.json"]
    watchlist = [r["ticker"] for r in prior["screen"]["shortlist"]]
    return {"screenForecastSha256": prior["archivedObjects"]["final-screen.json"]} | rank_screen(READ(screen_file), watchlist, rules)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="mode", required=True)
    f = commands.add_parser("freeze")
    for name in ("directory", "cash", "facts", "prior", "trailing"):
        f.add_argument(name, type=Path)
    s = commands.add_parser("score")
    s.add_argument("book", type=Path)
    s.add_argument("sha")
    for name in ("directory", "modern_index", "older_index"):
        s.add_argument(name, type=Path)
    current = commands.add_parser("live")
    current.add_argument("screen", type=Path)
    a = parser.parse_args()
    if a.mode == "freeze":
        result = freeze(a.directory, a.cash, a.facts, a.prior, a.trailing)
    elif a.mode == "score":
        result = evaluate(a.book, a.sha, a.directory, a.modern_index, a.older_index)
    else:
        result = live(a.screen)
    print(json.dumps(result, indent=2))
