"""Separate the operating earnings and multiple errors in matched five-year forecasts."""

import argparse
from collections import Counter
import json
import math
from pathlib import Path
import runpy
from statistics import fmean, median

HERE = Path(__file__).resolve().parent
DURABLE = runpy.run_path(str(HERE / "valuation-research-durable-earnings.py"))
STYLE = runpy.run_path(str(HERE / "valuation-research-broad-adaptive-style.py"))
DRIVERS, ECON, RESEARCH, READ, HASH, checked = (DURABLE[k] for k in ("DRIVERS", "ECON", "RESEARCH", "READ", "HASH", "checked"))
REGISTER = RESEARCH / "fair-value-broad-earnings-errors-registration.json"
RECEIPT = RESEARCH / "fair-value-broad-earnings-errors-receipt.json"
PRIMARY = "growthAtReasonablePrice"
HORIZON = 5


def inputs(root, spec):
    files = spec["files"]
    book = checked(root / "forecast.json", files["forecast.json"])
    financials = checked(root / "financials.json", files["financials.json"])
    assert book["formation"] == spec["formation"] and book["inputSha256"] == files["financials.json"]
    return book, financials


def source_facts(folder, rules):
    for name, pin in rules["modelFiles"].items():
        assert HASH((RESEARCH / name).read_bytes()) == pin, name
    source = READ(STYLE["REGISTRATION"])["sourceFiles"]
    return STYLE["read_facts"](folder, source)


def freeze(roots, facts_folder):
    rules = READ(REGISTER)
    facts = source_facts(facts_folder, rules)
    earnings, economics = READ(DURABLE["REGISTER"]), READ(ECON["REGISTER"])
    cohorts = {}
    for name, spec in rules["cohorts"].items():
        book, _ = inputs(roots[name], spec)
        day = spec["formation"]
        bases = {r["securityId"]: base for r in book["rows"] if r.get("forecasts") and
                 (base := DURABLE["operating_basis"](r)) is not None}
        peer_multiple = median(value["multiple"] for value in bases.values())
        peer_growth = median(value["opGrowth"] for value in bases.values())
        rows = {}
        for row in book["rows"]:
            if not row["eligible"]:
                continue
            cid, sid = row["issuerId"], row["securityId"]
            annual = ECON["annual_history"](facts[cid], day, earnings["annualHistoryYears"], verified_debt=True)
            assert all(r["filed"] < day for r in annual)
            path = DURABLE["forecast_company"](row, annual, bases[sid], peer_multiple, peer_growth, earnings, economics)
            for h, values in path["horizons"].items():
                values["prices"]["equalBlendCappedAt40Pct"] = row["forecasts"][h]["equalBlendCappedAt40Pct"]
            rows[sid] = {key: row[key] for key in ("issuerId", "price", "weight", "securityId")} | path
        cohorts[day] = {"formation": day, "sourceForecastSha256": spec["files"]["forecast.json"], "rows": rows}
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "cohorts": cohorts}


def error_breakdown(original, forecast, diag, methods):
    h = str(HORIZON)
    values = forecast["horizons"][h]
    eps = values["operatingEps"]
    multiple = forecast["exitMultiple"]
    actual_price = diag["terminalPrice"]
    smoothed = diag["smoothedFixedPathDiagnosticsPct"]
    eps_log_growth = (math.log1p(0.10) + smoothed["earningsPerShareSurprise"] / 100) * HORIZON
    actual_eps = forecast["startingOperatingEps"] * math.exp(eps_log_growth)
    actual_multiple = actual_price / actual_eps
    forecast_price = original["forecasts"][h][PRIMARY]
    earnings_gap = math.log(eps[PRIMARY] / actual_eps)
    multiple_gap = math.log(multiple / actual_multiple)
    assert math.isclose(earnings_gap + multiple_gap, math.log(forecast_price / actual_price), abs_tol=1e-10)
    alternatives = values["prices"] | {"actualEarningsOnly": actual_eps * multiple,
                                       "actualMultipleOnly": eps[PRIMARY] * actual_multiple}
    out = ("fixed10", "upsideProtected", PRIMARY, "equalBlendCappedAt40Pct", *methods[2:],
           "actualEarningsOnly", "actualMultipleOnly")
    return {**{key: diag[key] for key in ("ticker", "issuerId", "securityId", "weight", "initialFiling", "terminalFiling",
                                         "initialPrice", "terminalPrice", "splitFactor", "annualLogContributionPct")},
            "startingOperatingEps": forecast["startingOperatingEps"], "actualOperatingEps": actual_eps,
            "forecastOperatingEps": eps, "actualMultiple": actual_multiple, "forecastMultiple": multiple,
            "growthModelAnnualLogPriceErrorPct": {"earnings": 100 * earnings_gap / HORIZON,
                                                   "multiple": 100 * multiple_gap / HORIZON},
            "annualOperatingEpsLogErrorPct": {name: 100 * math.log(eps[name] / actual_eps) / HORIZON for name in methods},
            "priceErrorPp": {name: 100 * (alternatives[name] - actual_price) / original["price"] for name in out}}


def outcomes(root, spec, archive, facts, june_audit, methods):
    book, financial = inputs(root, spec)
    original = spec["originalOutcomeFile"]
    initial_score = checked(root / original, spec["files"][original])
    assert initial_score["forecastSha256"] == archive["sourceForecastSha256"]
    market = root / "market"
    manifest = checked(market / "source-manifest.json", initial_score["marketInputManifestSha256"])
    if pin := spec["supplementalPriceAuditSha256"]:
        score = checked(june_audit, pin)
        assert score["originalScoreSha256"] == spec["files"][original]
        assert score["originalForecastSha256"] == archive["sourceForecastSha256"]
    else:
        score = initial_score
    day, end = score["formation"], score["terminal"]
    assert day == archive["formation"] and score["horizon"] == HORIZON
    closing = {r["securityId"]: r for r in score["cases"] if r["healthy"]}
    assert closing.keys() == archive["rows"].keys()
    origin = {r["securityId"]: r["filing"] for r in financial["inputRows"][day]}
    rows, withheld = [], []
    for row in book["rows"]:
        if not row["eligible"]:
            continue
        sid, cid = row["securityId"], row["issuerId"]
        price = closing[sid]
        if price["status"] != "priced" or not (price["observedPrice"] or 0) > 0:
            reason = "price-" + price["status"]
        else:
            assert row["basis"]["accession"] == origin[sid]["accession"] and cid == origin[sid]["cik"]
            diag = DRIVERS["match_company"](row, origin[sid], facts[cid], price, market,
                                           manifest["sources"][price["ticker"] + ".json"], day, end, HORIZON)
            if not isinstance(diag, str) and diag["smoothedFixedPathDiagnosticsPct"] is not None:
                rows.append(error_breakdown(row, archive["rows"][sid], diag, methods))
                continue
            reason = diag if isinstance(diag, str) else "nonpositive-comparative-earnings"
        withheld.append({"ticker": price["ticker"], "issuerId": cid, "weight": row["weight"], "reason": reason})
    return {"formation": day, "terminal": end, "rows": rows, "withheld": withheld}


def weighted(rows, field, error):
    if not rows:
        return {}
    total = sum(row["weight"] for row in rows)
    return {metric: sum(row["weight"] * error(row[field][metric]) for row in rows) / total for metric in rows[0][field]}


def average_dates(windows, field, error):
    dates = [weighted(rows, field, error) for rows in windows if rows]
    return {k: fmean(day[k] for day in dates) for k in dates[0]} if dates else {}


def summary(windows, cap):
    by_date, sensitivity, attribution, largest_misses = {}, [], [], []
    for window in windows:
        day = window["formation"]
        group = [row for row in window["rows"] if row["weight"] >= cap]
        missing = [row for row in window["withheld"] if row["weight"] >= cap]
        measured = sum(row["weight"] for row in group)
        total = measured + sum(row["weight"] for row in missing)
        by_date[day] = {"matched": len(group), "eligible": len(group) + len(missing),
                        "matchedEligibleCapitalShare": measured / total if total else None,
                        "withheld": dict(Counter(r["reason"] for r in missing)),
                        "priceMaePp": weighted(group, "priceErrorPp", abs),
                        "annualOperatingEpsLogMaePp": weighted(group, "annualOperatingEpsLogErrorPct", abs)}
        attribution.append(group)
        if group:
            largest = max(group, key=lambda row: row["weight"])
            sensitivity.append([row for row in group if row is not largest])
            for row in group:
                contribution = row["weight"] / measured * abs(row["priceErrorPp"][PRIMARY])
                largest_misses.append((contribution, day, row["ticker"], row["growthModelAnnualLogPriceErrorPct"]))
    leads = sorted(largest_misses, key=lambda item: (-item[0], item[1], item[2]))[:5]
    return {"byFormation": by_date, "priceMaePp": average_dates(attribution, "priceErrorPp", abs),
            "priceMaeWithoutLargestEachDatePp": average_dates(sensitivity, "priceErrorPp", abs),
            "priceBiasPp": average_dates(attribution, "priceErrorPp", float),
            "annualOperatingEpsLogMaePp": average_dates(attribution, "annualOperatingEpsLogErrorPct", abs),
            "annualGrowthPriceErrorComponentsAbsPct": average_dates(attribution, "growthModelAnnualLogPriceErrorPct", abs),
            "largestGrowthModelErrors": [{"formation": day, "ticker": ticker, "weightedContributionPp": weighted_loss,
                                           "annualLogErrorPct": breakdown} for weighted_loss, day, ticker, breakdown in leads]}


def score(roots, facts_folder, forecast_file, june_audit):
    rules = READ(REGISTER)
    receipt = READ(RECEIPT)
    forecast = checked(forecast_file, receipt["objects"]["earnings-forecasts.json"])
    assert forecast["registrationSha256"] == receipt["registrationSha256"] == HASH(REGISTER.read_bytes())
    facts = source_facts(facts_folder, rules)
    windows = [outcomes(roots[name], spec, forecast["cohorts"][spec["formation"]], facts, june_audit, rules["methods"])
               for name, spec in rules["cohorts"].items()]
    return {"scope": rules["scope"], "horizon": HORIZON, "forecastSha256": HASH(forecast_file.read_bytes()),
            "atLeast100B": summary(windows, rules["primaryCapitalizationThreshold"]), "windows": windows}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    for mode in ("freeze", "score"):
        stage = modes.add_parser(mode)
        for name in ("january", "march", "june", "facts"):
            stage.add_argument(name, type=Path)
        if mode == "score":
            stage.add_argument("forecasts", type=Path)
            stage.add_argument("june_audit", type=Path)
    args = parser.parse_args()
    roots = {"january-2020": args.january, "march-2020": args.march, "june-2021": args.june}
    result = freeze(roots, args.facts) if args.mode == "freeze" else score(roots, args.facts, args.forecasts, args.june_audit)
    print(json.dumps(result, indent=2, sort_keys=True, allow_nan=False))
