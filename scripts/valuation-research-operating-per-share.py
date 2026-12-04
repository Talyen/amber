"""Sweep price forecasts that separate operating growth, share count and valuation."""

import argparse
import itertools
import json
import math
from pathlib import Path
import runpy
import statistics

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research" / "valuation"
REGISTRATION = RESEARCH / "fair-value-operating-per-share-registration.json"
PRIOR = runpy.run_path(str(ROOT / "scripts/valuation-research-market-anchor.py"))
PRICED = PRIOR["PRICED"]
READ, HASH = PRIOR["READ"], PRIOR["HASH"]
TERMS = ("upsideSalesWeight", "downsideSalesWeight", "marginWeight", "persistence",
         "salesThreshold", "multipleReversionWeight", "salesPremiumJustification", "shareChangeWeight")
METHODS = ("fixed8", "fixed10", "pricedGrowth", "revenueAndMargins", "twoSidedWithoutShareChange",
           "twoSidedPerShare", "twoSidedPerShareAt8", "upsideProtected")
SHARES_TAG = "WeightedAverageNumberOfDilutedSharesOutstanding"


def source_book(share_directory):
    index = share_directory / "share-source-index.json"
    expected = READ(REGISTRATION)["shareSourceIndexSha256"]
    assert HASH(index.read_bytes()) == expected
    manifest = READ(index)
    raw, descriptions = {}, {}
    for cik, source in manifest.items():
        name = f"{cik}.json"
        if source["status"] == "not-reported":
            descriptions[cik] = source
            continue
        file = share_directory / "facts" / name
        assert HASH(file.read_bytes()) == source["sha256"]
        row = READ(file)
        assert str(row["cik"]).zfill(10) == cik and row["tag"] == SHARES_TAG and row["taxonomy"] == "us-gaap"
        raw[cik] = row["units"]["shares"]
        descriptions[cik] = source
    return raw, descriptions


def share_change(row, series, formation):
    facts = row["facts"]
    if not facts or "start" not in facts["current"]:
        return None
    filing = row["filing"]
    if isinstance(filing, str):
        accession = filing
        latest_filed_day = formation
    else:
        accession = filing["accession"]
        latest_filed_day = min(formation, max(filing["filed"], filing["acceptedAt"][:10]))
    valid = [fact for fact in series if fact["accn"] == accession and fact["filed"] <= latest_filed_day and fact["val"] > 0]
    values = []
    for term in ("current", "prior"):
        span = (facts[term]["start"], facts[term]["end"])
        paired = {fact["val"] for fact in valid if (fact.get("start"), fact["end"]) == span}
        if len(paired) != 1:
            return None
        values.append(paired.pop())
    return {"accession": accession, "current": values[0], "prior": values[1],
            "logShareGrowth": math.log(values[0] / values[1])}


def fundamentals(dates, paths, shares, registry):
    earlier, later, five, priced, march, oldest = paths
    archive = READ(RESEARCH / "fair-value-earnings-power-archive.json")
    path = earlier / "forecasts.json"
    assert HASH(path.read_bytes()) == archive["objects"]["forecasts.json"]
    modern = {formation["formation"]: (formation["issuers"], formation["center"], "marketCap")
              for formation in READ(path)["formations"]}
    identities = {window["formation"]: {r["issuerId"]: r["securityId"] for r in window["roster"]}
                  for window in READ(earlier / "windows.json")["windows"]}
    receipts = (("fair-value-september-2021-five-year-freeze.json", five / "forecast.json", "forecast.json"),
                ("fair-value-march-2020-seven-year-freeze.json", march, "forecast.json"),
                ("fair-value-september-2003-seven-year-freeze.json", oldest, "forecasts.json"))
    for file, source, key in receipts:
        book = PRIOR["frozen_file"](source, file, key)
        modern[book["formation"]] = (book["included"], book["center"], "spyHoldingValue")
        identities[book["formation"]] = {r["issuerId"]: r.get("securityId") for r in book["included"]}
    assert set(modern) == set(dates)
    completed = {}
    share_cap = registry["maximumAbsoluteLogShareGrowth"]
    for day, (source, center, weight) in sorted(modern.items()):
        computed = PRICED["formation_rows"](source, center, weight, registry["minimumOperatingMargin"])
        selected = {}
        for row in source:
            shared = shares.get(row["issuerId"], [])
            change = share_change(row, shared, day) if shared else None
            if change:
                selected[row["issuerId"]] = change
        center_shares = PRICED["weighted_median"]([
            (max(-share_cap, min(share_cap, selected[row["issuerId"]]["logShareGrowth"])), row[weight])
            for row in source if row["issuerId"] in selected
        ]) if selected else 0.0
        verified = {row["issuerId"]: row for row in computed}
        result = []
        for row in dates[day]:
            reference = verified[row["issuerId"]]
            assert all(row[k] == reference[k] for k in ("ticker", "price", "weight"))
            change = selected.get(row["issuerId"])
            relative_shares = max(-share_cap, min(share_cap, change["logShareGrowth"])) - center_shares if change else 0.0
            result.append({**row, "securityId": identities[day][row["issuerId"]], "features": (
                reference["relativeRevenueGrowth"], reference["relativeMarginGrowth"],
                reference["logMultiplePremium"], relative_shares), "shareEvidence": change})
        completed[day] = result
    return completed


def combinations(reg):
    """Omit identical recipes when there is no multiple term or sales weight."""
    for terms in itertools.product(*(reg["grid"][name] for name in TERMS)):
        up, down, _margin, fade, threshold, multiple, premium, shares = terms
        if multiple == 0 and premium != 0:
            continue
        if up == down == 0 and threshold != 0:
            continue
        if up == down == shares == 0 and fade != reg["grid"]["persistence"][0]:
            continue
        yield terms


def ratios(grid, rows, years, rules, rate):
    """Return per-share price ratios with one matrix computation for the full grid."""
    sales, margin_growth, premium, shares = np.asarray([row["features"] for row in rows]).T
    ups, downs, margin_weight, fade, threshold, reversion, justified, share_weight = grid.T[:, :, None]
    annual = ups * np.maximum(0, sales - threshold) - downs * np.maximum(0, -sales - threshold)
    duration = (1 - fade ** years) / (1 - fade)
    volume = (annual - share_weight * shares) * duration
    margin = margin_growth * margin_weight * (1 - rules["marginFade"] ** years)
    excess = premium - justified * sales
    cap = rules["maximumAbsoluteLogMultiplePremium"]
    rerate = -reversion * np.clip(excess, -cap, cap) * (1 - rules["priceMultipleFade"] ** years)
    limit = rules["maximumAbsoluteAnnualLogPriceAdjustment"] * years
    return (1 + rate) ** years * np.exp(np.clip(volume + margin + rerate, -limit, limit))


def match(rows, marks, day, horizon):
    return [(row, marks[(day, horizon, row["ticker"])]) for row in rows]


def fit_grid(inputs, marks, grid, rules):
    per_date = {}
    shrink = rules["largestCompanyRemovalWeightInFit"]
    for day in rules["fitFormations"]:
        formation = []
        rows = inputs[day]
        for horizon in rules["horizons"]:
            if (day, horizon, rows[0]["ticker"]) not in marks:
                continue
            sample = [(row, actual) for row, actual in match(rows, marks, day, horizon) if actual is not None]
            completed, observed = zip(*sample)
            weight = np.array([row["weight"] for row in completed])
            error = np.abs(ratios(grid, completed, horizon, rules, rules["baseGrowth"]) -
                           np.array([actual / row["price"] for row, actual in sample]))
            full = np.average(error, axis=1, weights=weight)
            without = weight.copy()
            without[np.argmax(weight)] = 0
            partial = np.average(error, axis=1, weights=without)
            formation.append(100 * ((1 - shrink) * full + shrink * partial))
        per_date[day] = np.mean(formation, axis=0)
    return per_date


def select(grid, per_date, excluded=None):
    loss = np.mean([values for day, values in per_date.items() if day != excluded], axis=0)
    per_share = np.flatnonzero(grid[:, TERMS.index("shareChangeWeight")] > 0)
    without = np.flatnonzero(grid[:, TERMS.index("shareChangeWeight")] == 0)
    winners = {"auto": int(np.argmin(loss)), "twoSidedPerShare": int(per_share[np.argmin(loss[per_share])]),
               "twoSidedWithoutShareChange": int(without[np.argmin(loss[without])])}
    return {name: {"settings": dict(zip(TERMS, grid[index].tolist())), "fitScorePp": float(loss[index])}
            for name, index in winners.items()}


def forecast_book(rows_by_day, recipes, rules):
    models = ("twoSidedPerShare", "twoSidedWithoutShareChange")
    selected = np.array([[recipes[model]["settings"][key] for key in TERMS] for model in models])
    book = {}
    for day, rows in rows_by_day.items():
        predictions = {row["ticker"]: {} for row in rows}
        for horizon in rules["horizons"]:
            prices = ratios(selected, rows, horizon, rules, rules["baseGrowth"])
            under_alternative = ratios(selected[:1], rows, horizon, rules, rules["alternateBaseGrowth"])[0]
            key = str(horizon)
            for i, row in enumerate(rows):
                price = row["price"]
                forecast = {
                    "fixed8": price * 1.08 ** horizon, "fixed10": price * 1.10 ** horizon,
                    "pricedGrowth": row["variants"]["pricedGrowth"][key],
                    "revenueAndMargins": row["variants"]["revenueAndMargins"][key],
                    **{method: price * float(prices[j, i]) for j, method in enumerate(models)},
                    "twoSidedPerShareAt8": price * float(under_alternative[i]),
                }
                baseline = forecast["fixed10"]
                if forecast["pricedGrowth"] > baseline:
                    forecast["upsideProtected"] = forecast["pricedGrowth"]
                else:
                    proportion = rules["upsideProtection"]["twoSidedLogAdjustmentWeight"]
                    forecast["upsideProtected"] = baseline * (forecast["twoSidedPerShare"] / baseline) ** proportion
                predictions[row["ticker"]][key] = forecast
        book[day] = [{**{k: v for k, v in row.items() if k != "variants"}, "forecasts": predictions[row["ticker"]]}
                     for row in rows]
    return book


def _formation_forecasts(included, day, *, share_evidence, historical):
    rules = READ(REGISTRATION)
    priced_models = READ(RESEARCH / "fair-value-priced-growth-score.json")["models"]
    operating_models = READ(RESEARCH / "fair-value-operating-per-share-score.json")["assumptions"]
    center = PRICED["EARNINGS"]["weighted_center"]([{**row, "marketCap": row["weight"]} for row in included])
    peers = PRICED["formation_rows"](included, center, "weight", rules["minimumOperatingMargin"])
    limit = rules["maximumAbsoluteLogShareGrowth"]
    changes = [max(-limit, min(limit, evidence["logShareGrowth"])) if evidence else None for evidence in share_evidence]
    observed = [(change, row["weight"]) for change, row in zip(changes, included, strict=True) if change is not None]
    # Historical cohorts can predate comparable share disclosures. The current screen requires a measured reference.
    share_center = 0.0 if historical and not observed else PRICED["weighted_median"](observed)
    # Registered JSON digests distinguish the historical 0.0 from the current screen's 0.
    missing_change = 0.0 if historical else 0

    for row, peer, change, evidence in zip(included, peers, changes, share_evidence, strict=True):
        assert row["issuerId"] == peer["issuerId"]
        if historical:
            row.update(peer)
        else:
            row["price"] = peer["price"]
        row["features"] = (peer["relativeRevenueGrowth"], peer["relativeMarginGrowth"], peer["logMultiplePremium"],
                           change - share_center if change is not None else missing_change)
        if historical:
            row["shareEvidence"] = evidence
        row["variants"] = {}
        for name, source in (("pricedGrowth", "growthHurdle"), ("revenueAndMargins", "earningsExpansion")):
            recipe = priced_models[source]
            terms = PRICED["Terms"](*(recipe[key] for key in PRICED["Terms"]._fields))
            row["variants"][name] = {
                str(h): row["price"] * (1 + recipe["assumedAnnualGrowth"]) ** h * PRICED["factor"](peer, h, terms, recipe["approach"])
                for h in rules["horizons"]
            }
    return center, forecast_book({day: included}, operating_models, rules)[day]


def forecast_operators(included, day, *, use_comparable_shares=False):
    evidence = [row.get("shareEvidence") if use_comparable_shares else None for row in included]
    return _formation_forecasts(included, day, share_evidence=evidence, historical=True)


def forecast_current_operators(included, day):
    evidence = [row["shareEvidence"] for row in included]
    _, forecasts = _formation_forecasts(included, day, share_evidence=evidence, historical=False)
    return forecasts


def evaluate(book, marks, horizons, *, include_cases):
    windows = []
    headline = ("twoSidedPerShare", "twoSidedWithoutShareChange", "upsideProtected")
    for day, rows in book.items():
        for h in horizons:
            if (day, h, rows[0]["ticker"]) not in marks:
                continue
            measured, absent, changed = [], [], []
            for row, actual in match(rows, marks, day, h):
                price, weight = row["price"], row["weight"]
                pred = row["forecasts"][str(h)]
                if actual is None:
                    absent.append((row, pred))
                    continue
                errors = {k: 100 * (p - actual) / price for k, p in pred.items()}
                measured.append({"ticker": row["ticker"], "weight": weight, "errors": errors})
                if include_cases and (row["ticker"] in {"NVDA", "GOOGL", "MSFT", "AAPL", "AMZN"} or
                                      abs(errors["twoSidedPerShare"] - errors["pricedGrowth"]) >= 15):
                    changed.append({"ticker": row["ticker"], "weight": weight,
                                    "actual": actual, "formationClose": price, "forecasts": pred})
            full_cap = sum(row["weight"] for row in rows)
            observed_cap = sum(row["weight"] for row in measured)
            summary = PRIOR["statistics_for"](measured, METHODS)
            bounds = {}
            for candidate in headline:
                gap = (summary[candidate]["maePp"] - summary["pricedGrowth"]["maePp"]) * observed_cap
                max_missing = sum(100 * abs(pred[candidate] - pred["pricedGrowth"]) / row["price"] * row["weight"]
                                  for row, pred in absent)
                bounds[candidate] = [(gap - max_missing) / full_cap, (gap + max_missing) / full_cap]
            big = max(measured, key=lambda r: r["weight"])["ticker"]
            other = [r for r in measured if r["ticker"] != big]
            direction = {}
            for method in headline:
                votes = [(r["forecasts"][str(h)][method] - r["forecasts"][str(h)]["fixed10"]) / r["price"]
                         for r in rows]
                direction[method] = {"raised": sum(v > 0.001 for v in votes), "lowered": sum(v < -0.001 for v in votes)}
            windows.append({"formation": day, "horizon": h, "matched": len(measured), "eligible": len(rows),
                            "eligibleWeightShare": observed_cap / full_cap,
                            "shareCountEligibleWeightShare": sum(r["weight"] for r in rows if r["shareEvidence"]) / full_cap,
                            "largestMatchedIssuer": big, "metrics": summary,
                            "withoutLargest": PRIOR["statistics_for"](other, METHODS),
                            "forecastDirectionVsFixed10": direction, "boundsVsPricedGrowthPp": bounds,
                            "selectedCases": changed})
    return windows


def direct_dcf_comparison(book, marks):
    scores = []
    for window in READ(RESEARCH / "fair-value-additional-five-year-score.json")["windows"]:
        formation, dcf = window["formation"], window["dcfComparison"]
        exclude = {row["ticker"] for row in dcf["qualifiedPricesWithoutDcf"]}
        matched = []
        for row, actual in match(book[formation], marks, formation, 5):
            if actual is None or row["ticker"] in exclude:
                continue
            errors = {name: 100 * (estimate - actual) / row["price"] for name, estimate in row["forecasts"]["5"].items()}
            matched.append({"errors": errors, "weight": row["weight"]})
        comparison = PRIOR["statistics_for"](matched, METHODS)
        assert len(matched) == dcf["matched"]["issuers"] and math.isclose(
            sum(r["weight"] for r in matched), dcf["matchedMarketCap"])
        assert math.isclose(comparison["fixed10"]["maePp"], dcf["matched"]["maePp"]["fixed10"])
        scores.append({"formation": formation, "eligibleWeightShare": dcf["eligibleCapitalizationShare"],
                       "issuers": len(matched), "amberDcfMaePp": dcf["matched"]["maePp"]["amberDcf"],
                       "marketAnchoredDcfMaePp": dcf["matched"]["maePp"]["marketAnchoredDcf"],
                       "matchedForecasts": comparison})
    return scores


def run(paths, share_sources):
    rules = READ(REGISTRATION)
    for name, expected in rules["inputs"].items():
        assert HASH((RESEARCH / name).read_bytes()) == expected
    dates, marks = PRIOR["issuer_inputs"](*paths)
    shares, sources = source_book(share_sources)
    signals = fundamentals(dates, paths, shares, rules)
    grid = np.array(list(combinations(rules)))
    per_date = fit_grid(signals, marks, grid, rules)
    selection = select(grid, per_date)
    book = forecast_book(signals, selection, rules)
    checked = evaluate(book, marks, rules["horizons"], include_cases=True)
    fit, other = ([w for w in checked if (w["formation"] in per_date) == included] for included in (True, False))
    leave_one = []
    for day in per_date:
        choices = select(grid, per_date, excluded=day)
        refits = forecast_book({day: signals[day]}, choices, rules)
        left = evaluate(refits, marks, rules["horizons"], include_cases=False)
        leave_one.extend(left)
    without_one = {}
    for day in book:
        other_dates = PRIOR["across_dates"]([row for row in checked if row["formation"] != day])
        without_one[day] = other_dates["upsideProtected"]["maePp"] - other_dates["pricedGrowth"]["maePp"]
    report = {
        "role": rules["role"], "registrationSha256": HASH(REGISTRATION.read_bytes()), "settingsTested": len(grid),
        "assumptions": selection, "fitFormations": list(per_date), "formations": len(book), "windows": len(checked),
        "blindedMaturityForecasts": {"2020-03-31": "2027-03-31", "2020-06-30": "2027-06-30"},
        "byHorizon": {str(h): PRIOR["across_dates"]([w for w in checked if w["horizon"] == h]) for h in rules["horizons"]},
        "outsideCoefficientFit": PRIOR["across_dates"](other),
        "average": PRIOR["across_dates"](checked), "averageWithoutLargest": PRIOR["across_dates"](checked, "withoutLargest"),
        "fitAverage": PRIOR["across_dates"](fit), "fitLeaveOneFormationOut": PRIOR["across_dates"](leave_one),
        "upsideProtectedMinusPricedGrowthWithoutEachFormationPp": without_one,
        "directDcfComparison": direct_dcf_comparison(book, marks),
        "shareSources": sources, "report": checked, "limit": rules["limit"],
    }
    frozen = {"role": rules["role"], "registrationSha256": report["registrationSha256"], "assumptions": selection,
              "blindedMaturityForecasts": report["blindedMaturityForecasts"], "formations": book}
    return report, frozen


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    for name in ("earlier", "later", "five", "priced", "march", "oldest", "share_sources"):
        cli.add_argument(name, type=Path)
    cli.add_argument("--forecast", type=Path)
    args = cli.parse_args()
    paths = (args.earlier, args.later, args.five, args.priced, args.march, args.oldest)
    report, book = run(paths, args.share_sources)
    if args.forecast is not None:
        args.forecast.write_text(json.dumps(book, indent=2) + "\n")
    print(json.dumps(report, indent=2))
