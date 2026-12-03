"""Fit a point-in-time price anchor on public index history and replay frozen issuer forecasts."""

import argparse
from bisect import bisect_right
from calendar import monthrange
import csv
from datetime import date, timedelta
import itertools
import json
import math
from pathlib import Path
import runpy
import statistics

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research" / "valuation"
REGISTRATION = RESEARCH / "fair-value-market-anchor-registration.json"
PRICED = runpy.run_path(str(ROOT / "scripts/valuation-research-priced-growth.py"))
CHART = runpy.run_path(str(ROOT / "scripts/valuation-research-calibrated-september-score.py"))["chart_data"]
READ, HASH = PRICED["READ"], PRICED["HASH"]
TERMS = ("neutralAnnualGrowth", "tenYearYieldWeight", "termSpreadWeight", "fiveYearPriceGrowthWeight",
         "oneYearLogDrawdownWeight")
METHODS = (
    "fixed8", "fixed10", "fixed10PricedGrowth", "marketConstant", "marketMacro",
    "marketMacroPricedGrowth", "marketMacroRevenueOnly", "marketMacroRevenueAndMargins",
    "marketValidatedBlend", "marketValidatedBlendPricedGrowth",
)
FORMATIONS = ("2003-09-30", "2020-03-31", "2020-06-30", "2020-09-30", "2021-03-31",
              "2021-09-30", "2022-06-30", "2023-09-29")


def fed_values(file, series):
    with file.open(newline="") as handle:
        raw = csv.DictReader(handle)
        return {row["observation_date"]: float(row[series]) / 100 for row in raw if row[series] not in {"", "."}}


def market_inputs(directory, registry):
    for file, spec in registry["marketSources"].items():
        assert HASH((directory / file).read_bytes()) == spec["sha256"]
    closes, events = CHART(directory / "^GSPC.json")
    assert not events
    yields = [fed_values(directory / (name + ".csv"), name) for name in ("DGS10", "DGS3MO")]
    yield_days = sorted(yields[0].keys() & yields[1].keys())
    valid = {day: price for day, price in closes.items() if price is not None and price > 0}
    days = sorted(valid)
    monthly = {day[:7]: day for day in days}
    center = registry["featureCenters"]

    def describe(day):
        current = date.fromisoformat(day)
        cutoff = (current - timedelta(days=registry["yieldPublicationLagDays"])).isoformat()
        rate_day = yield_days[bisect_right(yield_days, cutoff) - 1]
        assert rate_day <= cutoff
        earlier_year = current.year - 5
        last_day = monthrange(earlier_year, current.month)[1]
        five_lookback = current.replace(year=earlier_year, day=min(current.day, last_day)).isoformat()
        past = days[bisect_right(days, five_lookback) - 1]
        assert past <= five_lookback
        one_year = (current - timedelta(days=365)).isoformat()
        peak = max(valid[k] for k in days[bisect_right(days, one_year):bisect_right(days, day)])
        long_yield, short_yield = (table[rate_day] for table in yields)
        cagr = (valid[day] / valid[past]) ** (1 / 5) - 1
        return {"yieldDate": rate_day, "fiveYearsEarlier": past, "indexClose": valid[day],
                "tenYearYield": long_yield, "termSpread": long_yield - short_yield,
                "fiveYearPriceGrowth": cagr, "oneYearLogDrawdown": math.log(valid[day] / peak)}

    def features(row):
        return [row[key] - center.get(key, 0) for key in
                ("tenYearYield", "termSpread", "fiveYearPriceGrowth", "oneYearLogDrawdown")]

    def bounded(grid, rows):
        vector = np.array([features(row) for row in rows])
        return np.clip(vector @ grid[:, 1:].T + grid[:, 0], *registry["nominalAnnualGrowthBounds"])

    grid = np.array(list(itertools.product(*(registry["settings"][term] for term in TERMS))))
    constants = np.flatnonzero(np.all(grid[:, 1:] == 0, axis=1))
    months = [month for month in sorted(monthly) if month >= registry["marketFormationFrom"]]
    assert all((int(b[:4]) - int(a[:4])) * 12 + int(b[5:]) - int(a[5:]) == 1 for a, b in zip(months, months[1:]))
    dates = [monthly[month] for month in months]
    growth = bounded(grid, [describe(day) for day in dates])
    prefixes = {}
    for h in registry["horizons"]:
        gap = 12 * h
        end_dates = dates[gap:]
        ratios = np.array([valid[end] / valid[start] for start, end in zip(dates, end_dates)])
        losses = np.abs((1 + growth[:-gap]) ** h - ratios[:, None]) / h
        prefixes[h] = (end_dates, np.vstack([np.zeros(len(grid)), np.cumsum(losses, axis=0)]))
    penalty = registry["slopePenalty"] * np.abs(grid[:, 1:]).sum(axis=1)

    def as_of(day):
        history = {}
        losses = []
        for h, (ends, prefix) in prefixes.items():
            # Prior market closes alone can enter training at a forecast origin.
            count = bisect_right(ends, (date.fromisoformat(day) - timedelta(days=1)).isoformat())
            if count < registry["minimumMaturedMonthsPerHorizon"]:
                return None
            assert ends[count - 1] < day
            history[str(h)] = {"maturedMonthlyResults": count, "lastOutcomeDate": ends[count - 1]}
            losses.append(prefix[count] / count)
        loss = np.mean(losses, axis=0)
        market = describe(day)
        forecast = bounded(grid, [market])[0]
        rank = np.argsort(loss + penalty, kind="stable")
        top = rank[:registry["topMarketSettingsToAverage"]]
        fixed = constants[np.argmin(loss[constants])]
        return {"inputs": market, "training": history,
                "constantAnnualGrowth": float(grid[fixed, 0]),
                "macroAnnualGrowth": float(np.mean(forecast[top])),
                "topSettings": top.tolist()}

    validation = registry["blendValidation"]
    blends = np.array([(a, b, round(1 - a - b, 8)) for a in validation["weights"] for b in validation["weights"]
                       if a + b <= 1])
    raw_forecasts = [(i, forecast) for i, day in enumerate(dates) if (forecast := as_of(day)) is not None]
    realized_tests = {}
    for h in registry["horizons"]:
        trials = [(i, f) for i, f in raw_forecasts if i + 12 * h < len(dates)]
        end_dates = [dates[i + 12 * h] for i, _ in trials]
        actual = np.array([valid[end] / valid[dates[i]] for (i, _), end in zip(trials, end_dates)])
        components = np.array([[0.08, 0.10, f["macroAnnualGrowth"]] for _, f in trials])
        losses = np.abs((1 + components @ blends.T) ** h - actual[:, None]) / h
        realized_tests[h] = (end_dates, np.vstack([np.zeros(len(blends)), np.cumsum(losses, axis=0)]))

    def with_validation(day):
        raw = as_of(day)
        if raw is None:
            return None
        recent_losses = []
        history = {}
        for h, (ends, prefix) in realized_tests.items():
            count = bisect_right(ends, (date.fromisoformat(day) - timedelta(days=1)).isoformat())
            n = min(count, validation["lookbackMaturedMonths"])
            if n:
                assert ends[count - 1] < day
            history[str(h)] = {"maturedValidationMonths": n, "lastOutcomeDate": ends[count - 1] if n else None}
            if n >= validation["minimumMaturedMonthsPerHorizon"]:
                recent_losses.append((prefix[count] - prefix[count - n]) / n)
        if len(recent_losses) == len(realized_tests):
            loss = np.mean(recent_losses, axis=0) + validation["macroWeightPenalty"] * blends[:, 2]
            weights = blends[np.argmin(loss)]
        else:
            weights = np.array([1., 0., 0.])
        rate = float(weights @ [0.08, 0.1, raw["macroAnnualGrowth"]])
        return {**raw, "validatedBlendAnnualGrowth": rate,
                "validatedBlendWeights": dict(zip(("fixed8", "fixed10", "marketMacro"), weights.tolist())),
                "blendValidation": history}

    def market_replay():
        rows = []
        for i, month in enumerate(months):
            if month < registry["marketAnnualReviewFrom"] or not month.endswith("-01"):
                continue
            day = dates[i]
            forecast = with_validation(day)
            if not forecast:
                continue
            for h in registry["horizons"]:
                j = i + 12 * h
                if j >= len(dates):
                    continue
                end = dates[j]
                rates = {"fixed8": 0.08, "fixed10": 0.1, "marketConstant": forecast["constantAnnualGrowth"],
                         "marketMacro": forecast["macroAnnualGrowth"],
                         "marketValidatedBlend": forecast["validatedBlendAnnualGrowth"]}
                realized = valid[end] / valid[day]
                errors = {method: 100 * ((1 + growth) ** h - realized) for method, growth in rates.items()}
                rows.append({"formation": day, "terminal": end, "horizon": h, "errors": errors})
        return rows

    return len(grid), with_validation, market_replay


def frozen_file(path, name, key):
    receipt = READ(RESEARCH / name)
    assert HASH(path.read_bytes()) == receipt["objects"][key]
    return READ(path)


def issuer_inputs(earlier, later, five, priced, march, oldest):
    priced_book = frozen_file(priced, "fair-value-priced-growth-freeze.json", "forecasts.json")
    priced_by_date = {row["formation"]: row["rows"] for row in priced_book["formations"]}
    sources_by_date = {sample["date"]: sample for sample in PRICED["panels"](earlier, later, five)}
    dates = {}
    marks = {}

    for day, source in sources_by_date.items():
        forecasts = {row["issuerId"]: row for row in priced_by_date[day]}
        roster = []
        for row in source["rows"]:
            keyed = forecasts[row["issuerId"]]
            assert row["price"] == keyed["price"] and row["ticker"] == keyed["ticker"]
            variants = {
                "pricedGrowth": keyed["forecasts"]["growthHurdle"],
                "revenueOnly": keyed["forecasts"]["revenueExpansion"],
                "revenueAndMargins": keyed["forecasts"]["earningsExpansion"],
            }
            marks[(day, source["horizon"], row["ticker"])] = source["observed"].get(row["issuerId"])
            roster.append({"ticker": row["ticker"], "issuerId": row["issuerId"], "price": row["price"],
                           "weight": row["weight"], "variants": variants})
        dates[day] = roster

    old = (
        (march, "fair-value-march-2020-seven-year-freeze.json", "forecast.json"),
        (oldest, "fair-value-september-2003-seven-year-freeze.json", "forecasts.json"),
    )
    for path, file, key in old:
        book = frozen_file(path, file, key)
        roster = []
        for row in book["included"]:
            variants = {name: {h: models[name] for h, models in row["forecasts"].items()} for name in
                        ("pricedGrowth", "revenueOnly", "revenueAndMargins")}
            roster.append({"ticker": row["ticker"], "issuerId": row["issuerId"], "price": row["formationClose"],
                           "weight": row["spyHoldingValue"], "variants": variants})
        dates[book["formation"]] = roster

    additional = READ(RESEARCH / "fair-value-additional-five-year-score.json")["windows"]
    interim = READ(RESEARCH / "fair-value-march-2020-interim-score.json")
    longest = READ(RESEARCH / "fair-value-september-2003-seven-year-score.json")
    windows = [(w["formation"], 5, w) for w in additional]
    windows += [(interim["formation"], w["years"], w) for w in interim["windows"]]
    windows.append((longest["formation"], 7, longest))
    for day, h, outcomes in windows:
        expected = {row["ticker"]: row["weight"] for row in dates[day]}
        actual = {r["ticker"]: r["actual"] for r in outcomes["paired"]}
        reported = {r["ticker"]: r["weight"] for r in [*outcomes["paired"], *outcomes["withheld"]]}
        assert reported == expected and len(actual) == len(outcomes["paired"])
        for ticker in reported:
            assert (day, h, ticker) not in marks
            marks[(day, h, ticker)] = actual.get(ticker)
    assert set(dates) == set(FORMATIONS)
    return dates, marks


def build_replay(dates, markets, horizons):
    result = {}
    for day, rows in sorted(dates.items()):
        signal = markets[day]
        assert signal
        candidate = signal["macroAnnualGrowth"]
        constant = signal["constantAnnualGrowth"]
        validated_rate = signal["validatedBlendAnnualGrowth"]
        values = []
        for row in rows:
            price = row["price"]
            models = {}
            for h in horizons:
                k = str(h)
                old = row["variants"]
                macro = price * (1 + candidate) ** h
                scale = ((1 + candidate) / 1.10) ** h
                models[k] = {
                    "fixed8": price * 1.08 ** h, "fixed10": price * 1.10 ** h,
                    "fixed10PricedGrowth": old["pricedGrowth"][k],
                    "marketConstant": price * (1 + constant) ** h, "marketMacro": macro,
                    "marketMacroPricedGrowth": old["pricedGrowth"][k] * scale,
                    "marketMacroRevenueOnly": old["revenueOnly"][k] * scale,
                    "marketMacroRevenueAndMargins": old["revenueAndMargins"][k] * scale,
                    "marketValidatedBlend": price * (1 + validated_rate) ** h,
                    "marketValidatedBlendPricedGrowth": old["pricedGrowth"][k] * ((1 + validated_rate) / 1.10) ** h,
                }
            values.append({**{k: v for k, v in row.items() if k != "variants"}, "forecasts": models})
        result[day] = {"anchor": signal, "issuers": values}
    return result


def statistics_for(rows, methods):
    if not rows:
        raise ValueError("Empty matched forecast sample.")
    weights = [row.get("weight", 1) for row in rows]
    total = sum(weights)
    measures = {}
    for method in methods:
        errors = [row["errors"][method] for row in rows]
        measures[method] = {
            "maePp": sum(w * abs(error) for w, error in zip(weights, errors)) / total,
            "signedErrorPp": sum(w * error for w, error in zip(weights, errors)) / total,
            "rmsePp": math.sqrt(sum(w * error ** 2 for w, error in zip(weights, errors)) / total),
        }
    return measures


def issuer_scores(book, marks, horizons):
    windows = []
    for day, formation in book.items():
        for h in horizons:
            rows = formation["issuers"]
            if not any((day, h, row["ticker"]) in marks for row in rows):
                continue
            measured, missing = [], []
            for row in rows:
                actual = marks[(day, h, row["ticker"])]
                price = row["price"]
                forecasts = row["forecasts"][str(h)]
                if actual is None:
                    delta = abs(forecasts["marketMacroPricedGrowth"] - forecasts["fixed10"]) * 100 / price
                    missing.append(delta * row["weight"])
                else:
                    errors = {method: 100 * (value - actual) / price for method, value in forecasts.items()}
                    measured.append({"ticker": row["ticker"], "weight": row["weight"], "errors": errors})
            metrics = statistics_for(measured, METHODS)
            covered = sum(row["weight"] for row in measured)
            full = sum(row["weight"] for row in rows)
            delta = (metrics["marketMacroPricedGrowth"]["maePp"] - metrics["fixed10"]["maePp"]) * covered
            limit = sum(missing)
            largest = max(measured, key=lambda row: row["weight"])["ticker"]
            remaining = [row for row in measured if row["ticker"] != largest]
            windows.append({"formation": day, "horizon": h, "eligible": len(rows), "matched": len(measured),
                            "eligibleWeightShare": covered / full, "largestMatchedIssuer": largest,
                            "metrics": metrics, "withoutLargest": statistics_for(remaining, METHODS),
                            "macroPricedGrowthMinusFixed10BoundsPp": [(delta - limit) / full, (delta + limit) / full]})
    return windows


def across_dates(windows, key="metrics"):
    groups = {row["formation"] for row in windows}
    methods = tuple(windows[0][key])
    return {m: {stat: statistics.fmean(statistics.fmean(row[key][m][stat] for row in windows if row["formation"] == date)
                                     for date in sorted(groups))
                for stat in ("maePp", "signedErrorPp", "rmsePp")} for m in methods}


def run(sources, earlier, later, five, priced, march, oldest):
    registration = READ(REGISTRATION)
    for file, digest in registration["issuerReceipts"].items():
        assert HASH((RESEARCH / file).read_bytes()) == digest
    horizons = registration["horizons"]
    setting_count, market, broad_replay = market_inputs(sources, registration)
    dates, outcomes = issuer_inputs(earlier, later, five, priced, march, oldest)
    book = build_replay(dates, {day: market(day) for day in FORMATIONS}, horizons)
    issuer = issuer_scores(book, outcomes, horizons)
    broad = broad_replay()
    broad_scores = {}
    for h in horizons:
        group = [row for row in broad if row["horizon"] == h]
        broad_scores[str(h)] = {"formations": len(group), "first": group[0]["formation"], "last": group[-1]["formation"],
                                "metrics": statistics_for(group, tuple(group[0]["errors"]))}
    result = {
        "role": registration["role"], "registrationSha256": HASH(REGISTRATION.read_bytes()),
        "marketSettingsPerFormation": setting_count, "indexPriceReplay": broad_scores,
        "decision": "Exclude the fitted market-rate anchor from the lead issuer model. Retain the fixed-rate controls. The rolling blend assigned no weight to the market features in these issuer formations.",
        "issuerFormations": len(dates), "issuerWindows": len(issuer),
        "issuerByHorizon": {str(h): across_dates([row for row in issuer if row["horizon"] == h]) for h in horizons},
        "issuerAverage": across_dates(issuer), "issuerAverageWithoutLargest": across_dates(issuer, "withoutLargest"),
        "issuerAverageSince2020": across_dates([row for row in issuer if row["formation"] >= "2020"]),
        "olderIssuerEvidence": "The September 2003 test has one mature seven-year window.",
        "anchors": {day: item["anchor"] for day, item in book.items()}, "report": issuer,
        "marketReplayWindows": broad, "limitation": registration["limitation"],
    }
    return result, {"role": registration["role"], "registrationSha256": result["registrationSha256"],
                    "horizons": horizons, "formations": book}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "earlier", "later", "five", "priced", "march", "oldest"):
        cli.add_argument(name, type=Path)
    cli.add_argument("--forecasts", type=Path)
    args = cli.parse_args()
    report, output = run(args.sources, args.earlier, args.later, args.five, args.priced, args.march, args.oldest)
    if args.forecasts is not None:
        args.forecasts.write_text(json.dumps(output, indent=2) + "\n")
    print(json.dumps(report, indent=2))
