"""Test a fixed market CAPE revaluation without changing company economics."""

import argparse
from collections import Counter
from datetime import datetime
import json
from pathlib import Path
import runpy
import statistics

BASE = runpy.run_path(str(Path(__file__).with_name("valuation-research-dcf-earnings-base.py")))
RESEARCH, READ, HASH, V, T = (BASE[k] for k in ("RESEARCH", "READ", "HASH", "V", "T"))
REGISTER = RESEARCH / "fair-value-market-cape-registration.json"
RECEIPT = RESEARCH / "fair-value-market-cape-receipt.json"
LEAD, GROWTH = "upsideProtected", V["PRIMARY"]
CORE = ("fixed8", "fixed10", "marketAdjustedFixed10", LEAD, "marketAdjustedLead")
GROWTH_PAIR = (GROWTH, "marketAdjustedGrowth")
OLD_SOURCES = {"1996-12-31": "fair-value-december-1996-seven-year-score.json",
               "2000-12-29": "fair-value-december-2000-seven-year-scorecard.json",
               "2003-09-30": "fair-value-september-2003-seven-year-score.json"}


def registration():
    rules = READ(REGISTER)
    for name, pin in rules["inputs"].items():
        assert HASH((RESEARCH / name).read_bytes()) == pin, name
    return rules


def month_key(text):
    year, month = map(int, text[:7].split("-"))
    assert 1 <= month <= 12
    return year * 12 + month - 1


def calendar_month(key):
    year, month = divmod(key, 12)
    return f"{year:04d}-{month + 1:02d}"


def capes(path, rules):
    import xlrd

    source = rules["capeSource"]
    assert HASH(path.read_bytes()) == source["sha256"]
    book = xlrd.open_workbook(file_contents=path.read_bytes(), on_demand=True)
    series = book.sheet_by_name(source["sheet"])
    header = series.row_values(7)
    assert header[0] == "Date" and header.count(source["column"]) == 1
    column = header.index(source["column"])
    observed = {}
    for i in range(8, series.nrows):
        value = series.cell_value(i, column)
        stamp = series.cell_value(i, 0)
        if not isinstance(value, (int, float)) or not isinstance(stamp, (int, float)):
            continue
        key = month_key(f"{stamp:.2f}".replace(".", "-"))
        assert key not in observed and value > 0
        observed[key] = value
    assert sorted(observed) == list(range(min(observed), max(observed) + 1))
    return observed


def market_basis(day, series, rules):
    cutoff = month_key(day) - rules["minimumObservationLagMonths"]
    count = rules["medianWindowMonths"]
    prior = [series[m] for m in range(cutoff - count, cutoff)]
    current, typical = series[cutoff], statistics.median(prior)
    multipliers = {str(h): (typical / current) ** (1 - 2 ** (-h / rules["multipleGapHalfLifeYears"]))
                   for h in BASE["HORIZONS"]}
    return {"observationMonth": calendar_month(cutoff), "observedCape": current,
            "firstReferenceMonth": calendar_month(cutoff - count), "trailingMedianCape": typical, "multipliers": multipliers}


def scenario_calendar(workbook, start):
    rules = registration()
    series = capes(workbook, rules)
    # The final row in a workbook vintage can describe a partial month.
    last_observation = max(series) - 1
    last_valuation_month = last_observation + rules["minimumObservationLagMonths"]
    return {"role": "Dated market multiple sensitivities from the frozen CAPE series",
            "registrationSha256": HASH(REGISTER.read_bytes()), "workbookSha256": rules["capeSource"]["sha256"],
            "lastObservationMonth": calendar_month(last_observation),
            "months": {calendar_month(m): market_basis(calendar_month(m), series, rules)
                       for m in range(month_key(start), last_valuation_month + 1)}}


def price_forecasts(row, horizons, market):
    forecasts = {}
    for h in horizons:
        original = row["forecasts"][h]
        prices = {name: original.get(name) for name in ("fixed8", "fixed10", LEAD, GROWTH)}
        product = market["multipliers"][h]
        for old, companion in (("fixed10", "marketAdjustedFixed10"), (LEAD, "marketAdjustedLead"),
                               (GROWTH, "marketAdjustedGrowth")):
            value = prices[old]
            prices[companion] = value * product if value is not None else None
        forecasts[h] = prices
    return {k: row[k] for k in ("ticker", "issuerId", "securityId", "price", "weight")} | {"forecasts": forecasts}


def freeze(workbook, current, trailing, operating, old_1996, old_2000):
    rules = registration()
    series = capes(workbook, rules)
    trail = READ(RESEARCH / "fair-value-trailing-earnings-receipt.json")
    decision = READ(RESEARCH / "fair-value-company-decision-receipt.json")
    assert HASH(trailing.read_bytes()) == trail["objects"]["forecast.json"]
    assert HASH(current.read_bytes()) == decision["objects"]["company-decisions-2026-11-30.json"]
    sources = (
        ("1996-12-31", old_1996, "fair-value-december-1996-seven-year-freeze.json", "forecast.json"),
        ("2000-12-29", old_2000, "fair-value-december-2000-seven-year-receipt.json", "forecast.json"),
        ("2003-09-30", operating, "fair-value-operating-per-share-freeze.json", "forecasts.json"),
    )
    modern = READ(trailing)["cohorts"]
    cohorts = {}
    for day, cohort in modern.items():
        basis = market_basis(day, series, rules)
        rows = []
        for row in cohort["rows"]:
            forecasts = {h: old | {GROWTH: old[T["ORIGINAL"]]} for h, old in row["forecasts"].items()}
            projected = price_forecasts(row | {"forecasts": forecasts}, map(str, BASE["HORIZONS"]), basis)
            rows.append(projected | {"qualified": row["qualifiedHealthyGrowth"]})
        cohorts[day] = {"market": basis, "rows": rows}
    for day, path, receipt, filename in sources:
        assert HASH(path.read_bytes()) == READ(RESEARCH / receipt)["objects"][filename]
        data = READ(path)
        prior = data["formations"][day] if day == "2003-09-30" else data["eligible"]
        basis = market_basis(day, series, rules)
        rows = [price_forecasts(r, ("7",), basis) for r in prior if r["ticker"] != "GE"]
        cohorts[day] = {"market": basis, "rows": rows}
    snapshot = READ(current)
    known = []
    basis = market_basis(snapshot["formation"], series, rules)
    for company in snapshot["companies"]:
        if not company["healthyGrowth"]:
            continue
        original = {h: {m: block["forecasts"][m]["horizonPrice"] for m in (LEAD, GROWTH)} |
                    {"fixed8": block["fixedQuotePaths"]["0.08"], "fixed10": block["fixedQuotePaths"]["0.1"]}
                    for h, block in company["horizons"].items()}
        row = {"ticker": company["ticker"], "price": company["formationPrice"], "issuerId": company["issuerId"],
               "securityId": company["securityId"], "weight": company["marketCapitalizationProxy"], "forecasts": original}
        known.append(price_forecasts(row, map(str, BASE["HORIZONS"]), basis))
    return {"role": rules["role"], "registrationSha256": HASH(REGISTER.read_bytes()),
            "cohorts": cohorts, "current": {"formation": snapshot["formation"], "market": basis,
                                           "watchlist": snapshot["watchlist"], "rows": known}}


def price_score(rows, observed, h, index_ratio, methods):
    key = str(h)
    eligible = [row for row in rows if all(row["forecasts"][key].get(m) is not None for m in methods)]
    measured, missing = [], []
    for row in eligible:
        mark = observed.get(row["ticker"])
        if mark is None:
            missing.append(row)
        else:
            errors = {m: 100 * (row["forecasts"][key][m] - mark) / row["price"] for m in methods}
            measured.append({**row, "actual": mark, "errors": errors})
    largest = max(measured, key=lambda row: row["weight"], default=None)
    summary = T["E"]["summarize"]
    calls = T["measure"](measured + [{**r, "actual": None} for r in missing], key, methods, index_ratio)["counts"]
    weight = sum(r["weight"] for r in eligible)
    bounds = {}
    comparisons = [(m, methods[0]) for m in methods[1:]]
    if LEAD in methods:
        comparisons.append(("marketAdjustedLead", LEAD))
    for m, reference in comparisons:
        known = sum(r["weight"] * (abs(r["errors"][m]) - abs(r["errors"][reference])) for r in measured)
        gap = sum(100 * r["weight"] * abs(r["forecasts"][key][m] - r["forecasts"][key][reference]) / r["price"]
                  for r in missing)
        bounds[f"{m} vs {reference}"] = [(known - gap) / weight, (known + gap) / weight]
    return {"eligible": len(eligible), "matched": len(measured), "matchedWeight": sum(r["weight"] for r in measured) / weight,
            "largest": largest["ticker"] if largest else None, "errors": summary(measured, "errors"),
            "withoutLargest": summary([r for r in measured if r is not largest], "errors"),
            "absoluteErrorDifferenceBoundsPp": bounds, "calls": calls}


def result(day, h, terminal, ratio, cohort, marks, modern):
    rows = cohort["rows"]
    cohorts = {"core": price_score(rows, marks, h, ratio, CORE)}
    if modern:
        cohorts["growth"] = price_score(rows, marks, h, ratio, GROWTH_PAIR)
    return {"formation": day, "horizon": h, "terminal": terminal, "market": cohort["market"],
            "indexPriceRatio": ratio, "scope": "modernHealthy" if modern else "olderOperating", "scores": cohorts}


def evaluate(path, pin, directory, index_file, older_index, december_score):
    rules = registration()
    assert HASH(path.read_bytes()) == pin
    frozen = READ(path)
    assert frozen["registrationSha256"] == HASH(REGISTER.read_bytes())
    cohorts = frozen["cohorts"]
    samples = V["EXPECTED"]["validation_inputs"](directory)[1]
    windows = []
    for (day, h), (terminal, ratio) in V["market_path"](index_file).items():
        cohort = cohorts[day]
        it = samples[day, h]
        V["NORMAL"]["verify_roster"](cohort["rows"], it["rows"], h)
        marks = {r["ticker"]: mark for r, mark in it["matched"]}
        eligible = cohort | {"rows": [r for r in cohort["rows"] if r["qualified"]]}
        windows.append(result(day, h, terminal, ratio, eligible, marks, True))
    index_source = READ(RESEARCH / "fair-value-market-anchor-registration.json")["marketSources"]["^GSPC.json"]
    assert HASH(older_index.read_bytes()) == index_source["sha256"]
    legacy, _ = T["E"]["INTERIM"]["CHART"]["chart_data"](older_index)
    for day, source in OLD_SOURCES.items():
        data = READ(RESEARCH / source)
        assert data["formation"] == day
        if day == "2000-12-29":
            receipt = READ(RESEARCH / "fair-value-december-2000-seven-year-receipt.json")
            assert HASH(december_score.read_bytes()) == receipt["objects"]["score.json"]
            data = READ(december_score)
        terminal = data["terminal"]
        lookup = {r["ticker"]: r for r in cohorts[day]["rows"]}
        marks = {}
        for row in data["paired"]:
            ticker = row["ticker"]
            if ticker not in lookup:
                continue
            original = lookup[ticker]
            assert row.get("price", row.get("formationClose")) == original["price"] and row["weight"] == original["weight"]
            marks[ticker] = row["actual"]
        ratio = data["indexPriceRatio"] if "indexPriceRatio" in data else legacy[terminal] / legacy[day]
        windows.append(result(day, 7, terminal, ratio, cohorts[day], marks, False))
    grouped = {}
    for h in BASE["HORIZONS"]:
        trials = [r for r in windows if r["horizon"] == h]
        by_sample = {}
        for name in trials[0]["scores"]:
            summaries = [w["scores"][name] for w in trials]
            totals = {}
            for method in summaries[0]["errors"]:
                stats = Counter()
                for batch in summaries:
                    stats.update(batch["calls"]["beatIndexBy25Pct"][method])
                totals[method] = {"weightedMaePp": statistics.fmean(s["errors"][method]["weightedMaePp"] for s in summaries),
                                  "weightedBiasPp": statistics.fmean(s["errors"][method]["weightedBiasPp"] for s in summaries),
                                  "weightedMaeWithoutLargestPp": statistics.fmean(s["withoutLargest"][method]["weightedMaePp"] for s in summaries),
                                  "majorIndexCalls": dict(stats)}
            by_sample[name] = {"windows": len(summaries), "matched": sum(s["matched"] for s in summaries), "results": totals}
        grouped[str(h)] = by_sample
    return {"role": rules["role"], "forecastSha256": pin, "resultsByHorizon": grouped, "windows": windows}


def upcoming(book):
    review = READ(RESEARCH / "fair-value-december-2021-forward-review-freeze.json")
    day = review["formation"]
    endpoint = review["upcomingValidation"]
    h = endpoint["horizon"]
    cohort = book["cohorts"][day]
    rows = [r for r in cohort["rows"] if r["qualified"]]
    reference = READ(V["CALLS"]["REGISTRATION"])
    threshold = (1 + reference["benchmarkRates"][0]) ** h / (1 - reference["minimumDiscount"])
    flags = {m: [r["ticker"] for r in rows if (r["forecasts"][str(h)].get(m) or 0) >= r["price"] * threshold]
             for m in (*CORE, *GROWTH_PAIR)}
    return {"formation": day, "horizon": h, "scheduledCloseUtc": endpoint["scheduledCloseUtc"],
            "originalForecastSha256": review["objects"]["forecast.json"], "eligible": len(rows), "calls": flags,
            "market": cohort["market"]}


def forward(path, day, horizon, terminal, original_sha, baseline, marks, market_file, market_source):
    receipt = READ(RECEIPT)
    key = receipt["forward"]
    close = datetime.fromisoformat(key["scheduledCloseUtc"])
    assert (day, horizon, terminal, original_sha) == (key["formation"], key["horizon"], close.date().isoformat(),
                                                      key["originalForecastSha256"])
    frozen_at = datetime.fromisoformat(receipt["frozenAtUtc"])
    registered_at = datetime.fromisoformat(receipt["forwardRegisteredAtUtc"])
    assert frozen_at <= registered_at < close < datetime.now(close.tzinfo)
    assert HASH(path.read_bytes()) == receipt["objects"]["forecast.json"]
    book = READ(path)
    assert book["registrationSha256"] == HASH(REGISTER.read_bytes()) and upcoming(book) == key
    cohort = book["cohorts"][day]
    V["NORMAL"]["verify_roster"](cohort["rows"], baseline, horizon)
    ratio = V["forward_market_factor"](market_file, market_source, day, terminal)
    eligible = cohort | {"rows": [row for row in cohort["rows"] if row["qualified"]]}
    return {"forecastSha256": receipt["objects"]["forecast.json"], "registeredCalls": key["calls"],
            **result(day, horizon, terminal, ratio, eligible, marks, True)}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    modes = cli.add_subparsers(dest="mode", required=True)
    builder = modes.add_parser("freeze")
    for arg in ("workbook", "current", "trailing", "operating", "old_1996", "old_2000"):
        builder.add_argument(arg, type=Path)
    scorer = modes.add_parser("score")
    scorer.add_argument("forecast", type=Path)
    scorer.add_argument("sha")
    for arg in ("directory", "index", "older_index", "december_score"):
        scorer.add_argument(arg, type=Path)
    calendar = modes.add_parser("calendar")
    calendar.add_argument("workbook", type=Path)
    calendar.add_argument("start")
    a = cli.parse_args()
    if a.mode == "calendar":
        data = scenario_calendar(a.workbook, a.start)
    elif a.mode == "freeze":
        data = freeze(a.workbook, a.current, a.trailing, a.operating, a.old_1996, a.old_2000)
    else:
        data = evaluate(a.forecast, a.sha, a.directory, a.index, a.older_index, a.december_score)
    print(json.dumps(data, indent=2))
