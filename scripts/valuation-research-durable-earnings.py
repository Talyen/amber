"""Freeze and evaluate separate sales, margin and diluted-share forecasts."""

import argparse
from datetime import date
import json
import math
from pathlib import Path
import runpy
import statistics

HERE = Path(__file__).resolve().parent
DRIVERS = runpy.run_path(str(HERE / "valuation-research-broad-value-drivers.py"))
BROAD = runpy.run_path(str(HERE / "valuation-research-broad-operating.py"))
READ, HASH, checked = (DRIVERS[name] for name in ("READ", "HASH", "checked"))
RESEARCH = DRIVERS["RESEARCH"]
REGISTER = RESEARCH / "fair-value-durable-earnings-registration.json"
PERIODS = ("current", "prior")
CONTROLS = ("fixed8", "fixed10", "upsideProtected", "growthAtReasonablePrice")
COHORTS = ("march-2020", "december-2021")
ECON = BROAD["ECONOMICS"]


def decay_sum(half_life, horizon):
    fade = 0.5 ** (1 / half_life)
    return (1 - fade ** horizon) / (1 - fade)


def limit(value, cap):
    return min(cap, max(-cap, value))


def operating_basis(row):
    shares = row.get("shareEvidence")
    periods = row.get("facts")
    if not shares or not periods or min(periods[k]["operatingIncome"] for k in PERIODS) <= 0:
        return None
    eps = [DRIVERS["annual_operating_income"](periods[k]) / shares[k] for k in PERIODS]
    return {"eps": statistics.fmean(eps), "opGrowth": math.log(eps[0] / eps[1]), "multiple": row["price"] / statistics.fmean(eps)}


def forecast_company(row, annual, reference, peer_multiple, peer_growth, rules, economics):
    current, prior = (row["facts"][k] for k in PERIODS)
    recent_growth = math.log((current["revenue"] / current["days"]) / (prior["revenue"] / prior["days"]))
    recent_margin = sum(p["operatingIncome"] / p["days"] for p in (current, prior)) / sum(
        p["revenue"] / p["days"] for p in (current, prior))
    historical = [r for r in annual if r.get("sales", 0) > 0 and r.get("op", 0) > 0]
    historical_growth, margin_anchor = recent_growth, recent_margin
    if len(historical) == rules["annualHistoryYears"]:
        years = (date.fromisoformat(historical[0]["end"]) - date.fromisoformat(historical[-1]["end"])).days / 365.2425
        historical_growth = math.log(historical[0]["sales"] / historical[-1]["sales"]) / years
        margin_anchor = statistics.median(r["op"] / r["sales"] for r in historical)
    recent_weight = rules["recentSalesWeight"]
    observed_growth = recent_weight * recent_growth + (1 - recent_weight) * historical_growth
    mature = math.log1p(rules["longRunSalesGrowth"])
    active = limit(observed_growth - mature, rules["maximumActiveSalesLogGrowth"])
    share_growth = limit(row["shareEvidence"]["logShareGrowth"], rules["maxAnnualShareLogChange"])
    invested = ECON["operating_economics"](annual, economics)
    productive = bool(invested and invested["moatScore"] == 3 and
                      (invested["incrementalReturn"] or 0) > economics["costOfCapital"] and active > 0)
    terminal_multiple = reference["multiple"] * (peer_multiple / reference["multiple"]) ** economics["medianMultipleLogWeight"]
    garp_active = limit(reference["opGrowth"] - peer_growth, economics["maxRelativeOperatingLogGrowth"])
    horizons = {}
    for horizon in (3, 5, 7):
        source = row["forecasts"][str(horizon)]
        garp = reference["eps"] * 1.10 ** horizon * math.exp(
            garp_active * decay_sum(economics["operatingGrowthHalfLifeYears"], horizon)) * terminal_multiple
        assert math.isclose(garp, source["growthAtReasonablePrice"], rel_tol=1e-11)
        margin = margin_anchor + (recent_margin - margin_anchor) * 0.5 ** (horizon / rules["marginHalfLifeYears"])
        eps = reference["eps"] * math.exp(
            mature * horizon + active * decay_sum(rules["salesHalfLifeYears"], horizon)) * margin / recent_margin
        diluted = eps * math.exp(-share_growth * decay_sum(rules["sharesHalfLifeYears"], horizon))
        added_growth = active * (decay_sum(rules["productiveSalesHalfLifeYears"], horizon) -
                                 decay_sum(rules["salesHalfLifeYears"], horizon)) if productive else 0
        forecasts = dict(zip(rules["methods"], (eps, diluted, diluted * math.exp(added_growth)), strict=True))
        prices = {name: source[name] for name in CONTROLS} | {name: value * terminal_multiple for name, value in forecasts.items()}
        horizons[str(horizon)] = {"operatingEps": forecasts | {"fixed10": reference["eps"] * 1.10 ** horizon,
                                                               "growthAtReasonablePrice": garp / terminal_multiple},
                                  "prices": prices}
    return {"productive": productive, "annualAccessions": [r["accession"] for r in annual],
            "startingOperatingEps": reference["eps"], "exitMultiple": terminal_multiple, "horizons": horizons}


def freeze(directories, facts_dirs):
    rules = READ(REGISTER)
    economics = READ(ECON["REGISTER"])
    facts = {}
    for folder in facts_dirs:
        facts |= DRIVERS["load_facts"](folder)
    cohorts = {}
    for name, folder in zip(COHORTS, directories, strict=True):
        receipt = READ(RESEARCH / f"fair-value-broad-{name}-freeze.json")
        pin = receipt["objects"]["forecast.json"]
        book = checked(folder / "forecast.json", pin)
        day = book["formation"]
        all_bases = {r["securityId"]: basis for r in book["rows"] if r.get("forecasts") and
                     (basis := operating_basis(r)) is not None}
        peer_multiple = statistics.median(b["multiple"] for b in all_bases.values())
        peer_growth = statistics.median(b["opGrowth"] for b in all_bases.values())
        companies = {}
        for row in book["rows"]:
            if row["eligible"]:
                cik, sid = row["issuerId"], row["securityId"]
                annual = ECON["annual_history"](facts[cik], day, rules["annualHistoryYears"], verified_debt=True)
                assert all(r["filed"] < day for r in annual)
                result = forecast_company(row, annual, all_bases[sid], peer_multiple, peer_growth, rules, economics)
                companies[sid] = {k: row[k] for k in ("price", "issuerId", "securityId", "weight")} | result
        cohorts[day] = {"sourceForecastSha256": pin, "rows": companies}
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "scorerSha256": HASH(Path(__file__).read_bytes()),
            "factsManifestSha256": [HASH((folder / "facts-manifest.json").read_bytes()) for folder in facts_dirs],
            "economicsRegistrationSha256": HASH(ECON["REGISTER"].read_bytes()), "cohorts": cohorts}


def evaluate(forecast, driver_score, outcome, market_path):
    day, years = outcome["formation"], outcome["horizon"]
    cohort = forecast["cohorts"][day]
    assert cohort["sourceForecastSha256"] == outcome["forecastSha256"]
    horizon = str(years)
    names = (*CONTROLS, *READ(REGISTER)["methods"])
    closes = {r["securityId"]: r for r in outcome["cases"]}
    rows = [{**r, "forecasts": {horizon: r["horizons"][horizon]["prices"]}} for r in cohort["rows"].values()]
    marked = {}
    for row in rows:
        sid = row["securityId"]
        close = closes[sid]
        row["ticker"] = close["ticker"] or sid
        marked[sid] = {"formationClose": row["price"], "marketCap": row["weight"],
                       "observed": {horizon: close["observedPrice"]}}
    source = market_path / "source-manifest.json"
    manifest = checked(source, outcome["marketInputManifestSha256"])
    index = market_path / "sp500.csv"
    assert HASH(index.read_bytes()) == manifest["sources"]["sp500.csv"]["sha256"]
    levels = BROAD["V"]["market_closes"](index)
    ratio = levels[outcome["terminal"]] / levels[day]
    filing_rows = {} if driver_score is None else {row["securityId"]: row for row in driver_score["rows"]}
    reports = {}
    for cut in (50e9, 100e9):
        subset = [row for row in rows if row["weight"] >= cut]
        price = BROAD["matched_metrics"](subset, marked, years, ratio, methods=names)
        measured = [row for row in subset if (row["securityId"] in filing_rows and
                    filing_rows[row["securityId"]]["smoothedFixedPathDiagnosticsPct"] is not None)]
        errors = {}
        for row in measured:
            diag = filing_rows[row["securityId"]]["smoothedFixedPathDiagnosticsPct"]
            observed_growth = (math.log1p(0.10) + diag["earningsPerShareSurprise"] / 100) * years
            start = row["startingOperatingEps"]
            errors[row["securityId"]] = {name: abs(math.log(value / start) - observed_growth) * 100 / years
                                         for name, value in row["horizons"][horizon]["operatingEps"].items()}
        annual_error = {name: sum(r["weight"] * errors[r["securityId"]][name] for r in measured) /
                        sum(r["weight"] for r in measured) for name in errors[measured[0]["securityId"]]} if measured else {}
        reports[str(int(cut))] = {"prices": price, "operatingEpsMatched": len(measured), "annualOperatingEpsLogMaePp": annual_error,
                                 "grewThroughProductiveInvestment": sum(row["productive"] for row in subset)}
    return {"formation": day, "terminal": outcome["terminal"], "horizon": years, "groups": reports}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    freeze_args = modes.add_parser("freeze")
    freeze_args.add_argument("formations", type=Path, nargs=2)
    freeze_args.add_argument("facts", type=Path, nargs="+")
    score_args = modes.add_parser("score")
    for name in ("freeze_file", "driver_score", "march_outcomes", "december_outcomes"):
        score_args.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.mode == "freeze":
        result = freeze(args.formations, args.facts)
    else:
        book = READ(args.freeze_file)
        assert book["registrationSha256"] == HASH(REGISTER.read_bytes())
        diagnostic = checked(args.driver_score, READ(RESEARCH / "fair-value-broad-value-drivers-receipt.json")["objects"]["score.json"])
        march = READ(RESEARCH / "fair-value-broad-march-2020-freeze.json")["historicalFiveYearRehearsal"]["objects"]
        december = READ(RESEARCH / "fair-value-broad-december-2021-rehearsal.json")["objects"]
        sources = ([checked(args.march_outcomes / "five-year-rehearsal.json", march["five-year-rehearsal.json"]), args.march_outcomes / "market"],
                   [checked(args.december_outcomes / "score.json", december["score.json"]), args.december_outcomes])
        result = {"forecastSha256": HASH(args.freeze_file.read_bytes()),
                  "windows": [evaluate(book, rows, price, market) for rows, (price, market) in zip(diagnostic["windows"], sources, strict=True)]}
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
