"""Compare original-share earnings forecasts and exit multiples on the same stocks."""

import argparse
from collections import Counter
from datetime import date, datetime, timedelta
import gzip
import json
import math
from pathlib import Path
import runpy
import statistics
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research/valuation"
REGISTER = RESEARCH / "fair-value-operating-endpoint-registration.json"
V = runpy.run_path(str(Path(__file__).with_name("valuation-research-shortlist-validation.py")))
U = runpy.run_path(str(Path(__file__).with_name("valuation-research-shortlist-underwriting.py")))
INTERIM = runpy.run_path(str(Path(__file__).with_name("valuation-research-march-2020-interim-score.py")))
READ, HASH, PRIMARY, POWER = V["READ"], V["HASH"], V["PRIMARY"], V["CURRENT"]["POWER"]
REVENUE_TAGS = V["ECONOMICS"]["FLOW"]["sales"]
SHARES = V["OPERATING"]["SHARES_TAG"]
FILING_TAG = "OperatingIncomeLoss"
NY = ZoneInfo("America/New_York")


def registration():
    rules = READ(REGISTER)
    for name, expected in rules["inputs"].items():
        assert HASH((RESEARCH / name).read_bytes()) == expected, name
    return rules


def original_values(fact_tree, base, endpoint, horizon, rules):
    original_day = date.fromisoformat(base["periodEnd"])
    expected = original_day + timedelta(days=round(365.2425 * horizon))
    form = base["form"].removesuffix("/A")
    distinct = {}
    for row in fact_tree.get(FILING_TAG, {}).get("units", {}).get("USD", []):
        if row["form"] != form or row["filed"] >= endpoint or row["filed"] <= row["end"] or not row.get("start"):
            continue
        end = date.fromisoformat(row["end"])
        width = (end - date.fromisoformat(row["start"])).days + 1
        if abs((end - expected).days) <= rules["fiscalEndDriftDays"] and abs(width - base["periodDays"]) <= 10:
            identity = (row["filed"], row["accn"], row["end"])
            distinct[identity] = {"accession": row["accn"], "filed": row["filed"], "form": form, "periodEnd": row["end"]}
    if not distinct:
        return None
    first = min(key[0] for key in distinct)
    original = [filing for key, filing in distinct.items() if key[0] == first]
    if len(original) != 1:
        return None
    filing, = original
    tags = {tag: fact_tree.get(tag, {}).get("units", {}).get("USD", []) for tag in (FILING_TAG, *REVENUE_TAGS)}
    report = POWER["comparable_facts"]({"facts": tags}, filing, endpoint)
    if report is None:
        return None
    share_facts = [f for f in fact_tree.get(SHARES, {}).get("units", {}).get("shares", [])
                   if f["accn"] == filing["accession"] and f["filed"] == first and f.get("start")]
    operating_eps = []
    evidence = {}
    for term in ("current", "prior"):
        period = report[term]
        shares = POWER["unique_fact"](share_facts, (period["start"], period["end"]))
        if not shares or shares <= 0:
            return None
        operating_eps.append(period["operatingIncome"] * 365.2425 / period["days"] / shares)
        evidence[term] = {**period, "dilutedShares": shares}
    return {"filing": filing, "annualizedOperatingEps": statistics.fmean(operating_eps), "periods": evidence}


def normalized_projection(row, source, horizon, rules):
    annual = U["annual_rates"](row["annualRecords"], 3)
    if not annual:
        return None
    span = (date.fromisoformat(annual[0]["periodEnd"]) - date.fromisoformat(annual[-1]["periodEnd"])).days / 365.2425
    growth = math.log(annual[0]["revenue"] / annual[-1]["revenue"]) / span
    center = math.log1p(rules["normalizedSalesGrowthCenter"])
    cap = rules["maxRelativeSalesLogGrowth"]
    active = (growth - center)
    fade = 0.5 ** (1 / rules["salesGrowthHalfLifeYears"])
    growth_factor = math.exp(center * horizon + max(-cap, min(cap, active)) * (1 - fade ** horizon) / (1 - fade))
    current = source["facts"]["current"]
    sales = current["revenue"] * 365.2425 / current["days"]
    margin = statistics.median(r["margin"] for r in annual)
    return sales * growth_factor * margin / row["shareEvidence"]["current"]


def freeze(directory, cash_file, facts_dir, prior_forecast):
    rules = registration()
    receipt = READ(RESEARCH / "fair-value-shortlist-underwriting-validation-receipt.json")
    assert HASH(prior_forecast.read_bytes()) == receipt["forecastSha256"]
    prior = READ(prior_forecast)["cohorts"]
    forecasts = {}
    for day, book, sources, _ in V["prepare_formations"](directory, cash_file, facts_dir, READ(V["REGISTRATION"])):
        frozen = []
        for row, prior_row in zip(book["rows"], prior[day], strict=True):
            assert all(row[k] == prior_row[k] for k in ("ticker", "issuerId", "price", "weight", "securityId"))
            if not prior_row["eligible"]:
                continue
            source = sources[row["issuerId"]]
            filing = source["filing"]
            base_eps = row["price"] / row["currentMultiple"]
            predictions = {}
            for h, estimates in row["forecasts"].items():
                horizon = int(h)
                eps = estimates["earningsGrowth"] / row["currentMultiple"]
                assert estimates[PRIMARY] == prior_row["forecasts"][h][PRIMARY]
                exit_multiple = estimates[PRIMARY] / eps
                projections = {"recentRelativeGrowth": eps,
                               **{f"fixed{int(rate * 100)}": base_eps * (1 + rate) ** horizon for rate in rules["fixedOperatingGrowthRates"]},
                               "normalizedSales": normalized_projection(row, source, horizon, rules)}
                predictions[h] = {"forecastEps": projections, "exitMultiple": exit_multiple, "originalPriceEstimate": estimates[PRIMARY]}
            frozen.append({**{k: row[k] for k in ("issuerId", "ticker", "securityId", "price", "weight")},
                           "startFiling": {**filing, "periodDays": source["facts"]["current"]["days"]},
                           "startEps": base_eps, "startShares": row["shareEvidence"]["current"], "horizons": predictions})
        forecasts[day] = frozen
    return {"role": rules["role"], "registrationSha256": HASH(REGISTER.read_bytes()),
            "priorForecastSha256": receipt["forecastSha256"], "cohorts": forecasts}


def bridge(path, formation, endpoint, first, last, price_at_formation, price_at_end, rules):
    chart = READ(path)["chart"]["result"][0]
    assert chart["meta"]["symbol"] == path.stem and chart["meta"]["currency"] == "USD"
    closes, changes = INTERIM["CHART"]["chart_data"](path)
    if not closes.get(formation) or not closes.get(endpoint):
        return None
    split = {datetime.fromtimestamp(event["date"], NY).date().isoformat(): event["numerator"] / event["denominator"]
             for event in chart.get("events", {}).get("splits", {}).values()}
    if any(formation < day <= endpoint for day in changes if day not in split):
        return None
    # The original-share endpoint includes in-window splits. The chart
    # adjusts both of its observations to a common share basis.
    chart_ratio = closes[endpoint] / closes[formation]
    nominal_ratio = price_at_end / price_at_formation
    if abs(chart_ratio / nominal_ratio - 1) > rules["maxRelativeChartRatioDiscrepancy"]:
        return None
    return math.prod(ratio for day, ratio in split.items() if first < day <= last), split


def measure(row, actual, basis, horizon):
    factor, splits = basis
    terminal_eps = actual["annualizedOperatingEps"] * factor
    # A major reported share shift needs its own review before trusting the
    # ratio of per-share earnings. Preserve the missed observation in coverage.
    share_ratio = actual["periods"]["current"]["dilutedShares"] / (row["startShares"] * factor)
    if not 0.60 <= share_ratio <= 1.67:
        return None
    p = row["horizons"][str(horizon)]
    eps = p["forecastEps"]
    if any(value is None for value in eps.values()):
        return None
    values = {"actualEps": terminal_eps, "splitFactorBetweenFilings": factor,
              "applicableStockSplits": {day: ratio for day, ratio in splits.items()
                                        if row["startFiling"]["filed"] < day <= actual["filing"]["filed"]},
              "epsErrors": {name: 100 * (value - terminal_eps) / row["startEps"] for name, value in eps.items()},
              "pricePredictions": {name: value * p["exitMultiple"] for name, value in eps.items()}}
    values["pricePredictions"]["actualEarningsOnly"] = terminal_eps * p["exitMultiple"]
    return values


def summarize(rows, key):
    if not rows:
        return {}
    weight = sum(r["weight"] for r in rows)
    return {method: {"weightedMaePp": sum(r["weight"] * abs(r[key][method]) for r in rows) / weight,
                     "weightedBiasPp": sum(r["weight"] * r[key][method] for r in rows) / weight}
            for method in rows[0][key]}


def call_counts(rows, ratio, horizon):
    control = READ(V["CALLS"]["REGISTRATION"])
    threshold = 1 - control["minimumDiscount"]
    path = (1 + control["benchmarkRates"][0]) ** horizon / threshold
    winners = {row["ticker"] for row in rows if row["actualPrice"] > row["price"] * ratio / threshold}
    counts = {}
    for model in ("recentRelativeGrowth", "normalizedSales", "fixed10", "upsideProtectedPrice"):
        called = [row for row in rows if row["pricePredictions"][model] >= row["price"] * path]
        hits = sum(row["ticker"] in winners for row in called)
        counts[model] = {"matched": len(rows), "calls": len(called), "hits": hits, "winners": len(winners),
                         "falsePositives": len(called) - hits, "missedWinners": len(winners) - hits}
    return counts


def score(forecast_file, forecast_sha, inputs, companyfacts, market, market_archive, index_file):
    rules = registration()
    assert HASH(forecast_file.read_bytes()) == forecast_sha
    forecast = READ(forecast_file)
    assert forecast["registrationSha256"] == HASH(REGISTER.read_bytes())
    prior_receipt = READ(RESEARCH / "fair-value-shortlist-underwriting-validation-receipt.json")
    assert forecast["priorForecastSha256"] == prior_receipt["forecastSha256"]
    cash_manifest = READ(V["NORMAL"]["RECEIPT"])
    cash_file, facts_directory = companyfacts
    assert HASH(cash_file.read_bytes()) == cash_manifest["objects"]["forecasts.json"]
    raw_pins = READ(cash_file)["sourceSha256ByCik"]
    source_urls = READ(market / "source-urls.json")
    specs = READ(V["MARKET_REGISTRATION"])["terminalSessions"]
    index = V["market_path"](index_file)
    samples = V["EXPECTED"]["validation_inputs"](inputs)[1]
    baseline = READ(RESEARCH / "fair-value-shortlist-validation-scorecard.json")["coverageByWindow"]
    eligible_counts = {(w["formation"], w["horizon"]): w["qualifiedHealthyGrowing"] for w in baseline}
    facts, source_evidence = {}, {}
    windows = []
    for day, endpoints in specs.items():
        for h, end in endpoints.items():
            horizon = int(h)
            marks = {r["ticker"]: (r, val) for r, val in samples[(day, horizon)]["matched"]}
            included, missing = [], []
            assert len(forecast["cohorts"][day]) == eligible_counts[(day, horizon)]
            for row in forecast["cohorts"][day]:
                ticker, cik = row["ticker"], row["issuerId"]
                def skip(reason):
                    missing.append({"ticker": ticker, "weight": row["weight"], "reason": reason})

                if ticker not in marks or ticker not in source_urls:
                    skip("unavailable-reconciled-market-price")
                    continue
                original, actual_price = marks[ticker]
                assert all(row[key] == original[key] for key in ("price", "weight", "securityId", "issuerId"))
                if cik not in facts:
                    raw = gzip.decompress((facts_directory / (cik + ".json.gz")).read_bytes())
                    assert HASH(raw) == raw_pins[cik]
                    facts[cik] = json.loads(raw)["facts"]["us-gaap"]
                actual = original_values(facts[cik], row["startFiling"], end, horizon, rules)
                if actual is None:
                    skip("unavailable-comparable-original-earnings-or-shares")
                    continue
                chart_file = market / (ticker + ".json")
                source_evidence[ticker] = {"url": source_urls[ticker], "sha256": HASH(chart_file.read_bytes())}
                basis = bridge(chart_file, day, end, row["startFiling"]["filed"], actual["filing"]["filed"],
                               row["price"], actual_price, rules)
                if basis is None:
                    skip("unreconciled-daily-price-ratio")
                    continue
                measured = measure(row, actual, basis, horizon)
                if measured is None:
                    skip("unreconciled-diluted-share-basis-or-missing-forecast")
                    continue
                price_variants = measured["pricePredictions"]
                for name in ("fixed8", "fixed10", "upsideProtected"):
                    price_variants[name + ("Quote" if name.startswith("fixed") else "Price")] = original["forecasts"][h][name]
                if measured["actualEps"] > 0:
                    actual_multiple = actual_price / measured["actualEps"]
                    price_variants["actualMultipleOnly"] = row["horizons"][h]["forecastEps"]["recentRelativeGrowth"] * actual_multiple
                else:
                    actual_multiple = None
                errors = {name: 100 * (value - actual_price) / row["price"] for name, value in price_variants.items()}
                included.append({**row, "actualOperatingEarnings": actual, "actualPrice": actual_price, **measured,
                                 "actualExitMultiple": actual_multiple, "priceErrors": errors})
            largest = max(included, key=lambda r: r["weight"])["ticker"] if included else None
            comparable = [r for r in included if r["actualExitMultiple"] is not None]
            coverage = sum(r["weight"] for r in included) / sum(r["weight"] for r in [*included, *missing])
            assert index[(day, horizon)][0] == end
            windows.append({"formation": day, "horizon": horizon, "terminal": end, "matched": len(included),
                            "eligibleWeightShare": coverage, "misses": dict(Counter(r["reason"] for r in missing)),
                            "priceDiagnosticMatched": len(comparable), "largestPairedTicker": largest,
                            "earningsErrors": summarize(included, "epsErrors"), "priceErrors": summarize(comparable, "priceErrors"),
                            "earningsWithoutLargest": summarize([r for r in included if r["ticker"] != largest], "epsErrors"),
                            "priceWithoutLargest": summarize([r for r in comparable if r["ticker"] != largest], "priceErrors"),
                            "calls25PctAheadOfIndex": call_counts(included, index[(day, horizon)][1], horizon),
                            "included": included, "missing": missing})
    totals = {}
    for horizon in sorted({w["horizon"] for w in windows}):
        group = [w for w in windows if w["horizon"] == horizon]
        summary = {"windows": len(group), "observations": sum(w["matched"] for w in group),
                   "priceDiagnosticObservations": sum(w["priceDiagnosticMatched"] for w in group)}
        for field in ("earningsErrors", "priceErrors", "earningsWithoutLargest", "priceWithoutLargest"):
            matched = [w[field] for w in group if w[field]]
            summary[field] = {name: {metric: statistics.fmean(w[name][metric] for w in matched)
                                     for metric in ("weightedMaePp", "weightedBiasPp")}
                              for name in matched[0]} if matched else {}
        summary["calls25PctAheadOfIndex"] = {}
        for name in group[0]["calls25PctAheadOfIndex"]:
            counts = Counter()
            for window in group:
                counts.update(window["calls25PctAheadOfIndex"][name])
            summary["calls25PctAheadOfIndex"][name] = dict(counts)
        totals[str(horizon)] = summary
    return {"role": rules["role"], "registrationSha256": forecast["registrationSha256"],
            "forecastSha256": forecast_sha, "marketArchiveSha256": market_archive, "totals": totals,
            "windows": windows, "marketSources": source_evidence}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    sub = cli.add_subparsers(dest="method", required=True)
    f = sub.add_parser("freeze")
    for name in ("inputs", "cash_file", "facts", "prior_forecast"):
        f.add_argument(name, type=Path)
    s = sub.add_parser("score")
    s.add_argument("forecast", type=Path)
    s.add_argument("forecast_sha")
    for name in ("inputs", "cash_file", "facts", "market"):
        s.add_argument(name, type=Path)
    s.add_argument("market_archive_sha")
    s.add_argument("index_file", type=Path)
    args = cli.parse_args()
    result = (freeze(args.inputs, args.cash_file, args.facts, args.prior_forecast) if args.method == "freeze"
              else score(args.forecast, args.forecast_sha, args.inputs, (args.cash_file, args.facts),
                         args.market, args.market_archive_sha, args.index_file))
    print(json.dumps(result, indent=2))
