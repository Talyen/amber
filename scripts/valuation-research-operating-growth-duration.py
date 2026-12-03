"""Test whether unusually persistent operating growth deserves a longer fade."""

import argparse
import json
import math
from pathlib import Path
import runpy
from statistics import fmean

HERE = Path(__file__).resolve().parent
BASE = runpy.run_path(str(HERE / "valuation-research-growth-scenarios.py"))
READ, HASH, RESEARCH, PINNED, DURABLE = (BASE[key] for key in ("READ", "HASH", "RESEARCH", "pinned", "DURABLE"))
REGISTER = RESEARCH / "fair-value-operating-growth-duration-registration.json"
RECEIPT = RESEARCH / "fair-value-operating-growth-duration-receipt.json"
CAPPED, GARP = BASE["CAPPED"], BASE["GARP"]
PERSISTENT, BROAD = "persistentOperatingGrowth", "allPositiveOperatingGrowth"
METHODS = (CAPPED, PERSISTENT, BROAD, "fixed8", "fixed10")


def plan():
    rules = READ(REGISTER)
    return {name: PINNED(RESEARCH / name, digest) for name, digest in rules["inputs"].items()}


def active_growth(forecasts, duration, market):
    first, later = (forecasts[str(h)][GARP] for h in (3, 5))
    strength = (math.log(later / first) - 2 * math.log1p(market)) / (duration[5] - duration[3])
    seven = forecasts["7"][GARP]
    expected = later * (1 + market) ** 2 * math.exp(strength * (duration[7] - duration[5]))
    assert math.isclose(expected, seven, rel_tol=1e-11)
    return strength


def persistence(sales, margin, hurdle):
    if not sales or not margin or sales["accessions"] != margin["annualAccessions"]:
        return None
    sales_growth = sales["annualSalesLogGrowth"]
    profit = [s + m for s, m in zip(sales_growth, margin["annualOperatingMarginLogChanges"], strict=True)]
    assert len(profit) == 2
    return {"annualProfitLogGrowth": profit, "qualifies": min(sales_growth) > 0 and min(profit) > hurdle}


def freeze(sales_path, margin_path):
    inputs = plan()
    sources = {}
    for name, path in (("growth-scenarios", sales_path), ("margin-persistence", margin_path)):
        receipt = inputs[f"fair-value-{name}-receipt.json"]
        source = PINNED(path, receipt["objects"]["forecasts.json"])
        assert source["registrationSha256"] == receipt["registrationSha256"]
        sources[name] = source
    original, margins = sources.values()
    assert original["healthForecastSha256"] == margins["healthForecastSha256"]
    economics = inputs["fair-value-business-economics-registration.json"]
    cap_rule = inputs["fair-value-capped-transfer-registration.json"]["candidates"][CAPPED]
    old_half_life = economics["operatingGrowthHalfLifeYears"]
    assert old_half_life == 2
    duration = {h: DURABLE["decay_sum"](old_half_life, h) for h in (3, 5, 7)}
    extension = {h: DURABLE["decay_sum"](4, h) - d for h, d in duration.items()}
    market = economics["marketPriceGrowth"]
    cohorts = {}
    for name, cohort in original["cohorts"].items():
        other = margins["cohorts"][name]
        assert all(cohort[k] == other[k] for k in ("formation", "terminal", "sourceForecastSha256"))
        assert cohort["rows"].keys() == other["rows"].keys()
        rows = {}
        for sid, row in cohort["rows"].items():
            margin = other["rows"][sid]
            assert all(row[k] == margin[k] for k in ("issuerId", "weight", "price"))
            point = row["forecasts"]
            strength = active_growth(point, duration, market)
            assert abs(strength) <= economics["maxRelativeOperatingLogGrowth"] + 1e-10
            evidence = persistence(row["salesScenarioEvidence"], margin["marginTrendEvidence"], math.log1p(market))
            broad = strength if strength > 1e-10 else 0
            eligible = bool(broad and evidence and evidence["qualifies"])
            active = {PERSISTENT: broad if eligible else 0, BROAD: broad}
            forecasts, eps_factors = {}, {}
            for horizon, values in point.items():
                assert math.isclose(values[CAPPED], margin["forecasts"][horizon][CAPPED], rel_tol=1e-11)
                factors = {method: math.exp(growth * extension[int(horizon)]) for method, growth in active.items()}
                prices = {method: BASE["ENTERPRISE"]["capped"](row, values, values[GARP] * factor, cap_rule)
                          if factor > 1 else values[CAPPED] for method, factor in factors.items()}
                forecasts[horizon] = {method: values[method] for method in METHODS if method in values} | prices
                eps_factors[horizon] = factors
            rows[sid] = {key: row[key] for key in ("issuerId", "securityId", "name", "price", "weight")} | {
                "forecasts": forecasts, "epsFactors": eps_factors, "qualifyingGrowth": eligible, "annualEvidence": evidence}
        cohorts[name] = {key: cohort[key] for key in ("formation", "terminal", "sourceForecastSha256")} | {"rows": rows}
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "healthForecastSha256": original["healthForecastSha256"],
            "cohorts": cohorts}


def score(forecast, development):
    inputs = plan()
    receipt = READ(RECEIPT)
    digest = receipt["objects"]["forecasts.json"]
    book = PINNED(forecast, digest)
    assert book["registrationSha256"] == receipt["registrationSha256"] == HASH(REGISTER.read_bytes())
    rules = inputs["fair-value-operating-acceleration-registration.json"]
    calls = inputs["fair-value-undervaluation-registration.json"]
    ranking = inputs["fair-value-shortlist-ranking-registration.json"]
    rate, discount = calls["benchmarkRates"][0], calls["minimumDiscount"]
    periods = BASE["TRIAL"]["development_windows"](book, rules, development)
    output = {}
    for horizon, windows in periods.items():
        coverage = {}
        for day, rows in windows.items():
            covered = [row for row in rows if row["qualifyingGrowth"]]
            modified = [row for row in covered if row["forecasts"][PERSISTENT] > row["forecasts"][CAPPED]]
            coverage[day] = {"qualifying": len(covered), "pricesIncreased": len(modified),
                             "increasedAndMatched": sum(row["observed"] is not None for row in modified)}
        report = BASE["STYLE"]["report_methods"](windows, METHODS, rate, discount, horizon)
        output[horizon] = {"priceAndCalls": report, "coverage": coverage,
                           "sameSize": BASE["RANKING"]["compare"](windows, METHODS, horizon, rate, discount, ranking)}
    primary = output[5]["priceAndCalls"]
    error, omit = primary["error"], primary["withoutLargestEachDate"]
    hits = output[5]["sameSize"]["methods"]
    advance = (error[PERSISTENT]["maePp"] < min(error[CAPPED]["maePp"], error[BROAD]["maePp"])
               and error[PERSISTENT]["rmsePp"] < error[CAPPED]["rmsePp"]
               and omit[PERSISTENT]["maePp"] < omit[CAPPED]["maePp"]
               and hits[PERSISTENT]["hits"] >= hits[CAPPED]["hits"])
    filed = PINNED(development / "earnings-score.json", rules["developmentEarningsSha256"])
    by_date = {cohort["formation"]: cohort["rows"] for cohort in book["cohorts"].values()}
    earnings = {}
    for window in filed["windows"]:
        day = window["formation"]
        rows = [(row, by_date[day][row["securityId"]]) for row in window["rows"] if row["securityId"] in by_date[day]]
        weight = sum(row["weight"] for row, _ in rows)
        earnings[day] = {method: sum(
            row["weight"] * abs(math.log(row["forecastOperatingEps"][GARP] *
                forecast["epsFactors"]["5"].get(method, 1) / row["actualOperatingEps"])) * 20 / weight
            for row, forecast in rows) for method in (GARP, PERSISTENT, BROAD)}
    eps_mae = {method: fmean(row[method] for row in earnings.values()) for method in (GARP, PERSISTENT, BROAD)}
    return {"registrationSha256": book["registrationSha256"], "forecastSha256": digest,
            "development": output, "annualOperatingEpsLogMaePp": eps_mae, "advanceCandidate": advance}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    freeze_parser = modes.add_parser("freeze")
    for name in ("sales", "margin"):
        freeze_parser.add_argument(name, type=Path)
    score_parser = modes.add_parser("score")
    score_parser.add_argument("forecast", type=Path)
    score_parser.add_argument("development", type=Path)
    args = parser.parse_args()
    result = freeze(args.sales, args.margin) if args.mode == "freeze" else score(args.forecast, args.development)
    print(json.dumps(result, indent=2, sort_keys=True, allow_nan=False))
