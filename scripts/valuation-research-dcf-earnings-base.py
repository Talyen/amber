"""Compare current and historical earnings anchors in the same reinvestment DCF."""

import argparse
import json
import math
from pathlib import Path
import runpy
import statistics

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research/valuation"
REGISTER = RESEARCH / "fair-value-dcf-earnings-base-registration.json"
T = runpy.run_path(str(Path(__file__).with_name("valuation-research-trailing-earnings.py")))
D = runpy.run_path(str(Path(__file__).with_name("valuation-research-company-decision.py")))
V, ECONOMICS, READ, HASH = T["V"], T["ECONOMICS"], T["READ"], T["HASH"]
CURRENT = D["CURRENT"]
OLD_DCF = "reinvestmentDcf"
RECENT_DCF = "reinvestmentWithTrailingEarnings"
SMOOTHED_DCF = "reinvestmentWithSmoothedTrailingEarnings"
CONTROLS = ("fixed8", "fixed10", "upsideProtected", V["PRIMARY"])
HORIZONS = (3, 5, 7)


def registration():
    rules = READ(REGISTER)
    for name, pin in rules["inputs"].items():
        assert HASH((RESEARCH / name).read_bytes()) == pin, name
    return rules


def current_value(row, accounting, model):
    original = row["operatingEconomics"]
    shares = row["shareEvidence"]
    projections = {str(h): {m: row["forecasts"][str(h)][m] for m in (*CONTROLS, OLD_DCF)} |
                   {RECENT_DCF: None, SMOOTHED_DCF: None} for h in HORIZONS}

    def project(basis, h):
        return ECONOMICS["projected_equity"](basis, shares["current"], h, model["baseFadeYears"], model)

    if original is None or not shares:
        return projections, None, "unverified-operating-capital-or-diluted-shares"
    for h in HORIZONS:
        assert math.isclose(projections[str(h)][OLD_DCF], project(original, h), rel_tol=1e-12)
    if accounting is None:
        return projections, None, "trailing-earnings-unavailable"

    periods = accounting["facts"]
    npats = {name: block["operatingIncome"] / block["days"] * 365.2425 * (1 - model["taxRate"])
             for name, block in periods.items() if name in ("current", "prior")}
    if npats["current"] <= 0:
        return projections, None, "nonpositive-trailing-operating-income"
    recent = {**original, "startingNopat": npats["current"]}
    smoothed = {**original, "startingNopat": statistics.fmean(npats.values())} if npats.get("prior", 0) > 0 else None
    for h in HORIZONS:
        projections[str(h)][RECENT_DCF] = project(recent, h)
        if smoothed is not None:
            projections[str(h)][SMOOTHED_DCF] = project(smoothed, h)

    evidence = {"existingNopat": original["startingNopat"], "trailingNopat": npats["current"],
                "previousTrailingNopat": npats.get("prior"), "currentDilutedShares": shares["current"],
                "verifiedNetDebt": original["netDebt"], "reinvestmentRate": original["reinvestmentRate"],
                "marginalReturnAssumed": original["marginalReturnAssumed"], "trailingSource": accounting["evidence"]}
    return projections, evidence, None


def company(row, accounting, model, qualified):
    values, evidence, reason = current_value(row, accounting, model)
    return {k: row[k] for k in ("ticker", "issuerId", "securityId", "price", "weight")} | {
        "qualifiedHealthyGrowth": qualified, "forecasts": values, "evidence": evidence, "unavailable": reason,
    }


def freeze(directory, cash, facts, trailing):
    rules = registration()
    receipt = READ(RESEARCH / "fair-value-trailing-earnings-receipt.json")
    assert HASH(trailing.read_bytes()) == receipt["objects"]["forecast.json"]
    prior = READ(trailing)["cohorts"]
    model = READ(ECONOMICS["REGISTER"])
    cohorts = {}
    for day, book, _, _ in V["prepare_formations"](directory, cash, facts, READ(V["REGISTRATION"])):
        pairs = []
        for row, known in zip(book["rows"], prior[day]["rows"], strict=True):
            assert all(row[k] == known[k] for k in ("issuerId", "price", "securityId", "weight"))
            assert row["forecasts"]["5"][V["PRIMARY"]] == known["forecasts"]["5"][T["ORIGINAL"]]
            pairs.append(company(row, known["accounting"], model, known["qualifiedHealthyGrowth"]))
        cohorts[day] = pairs
    return {"role": rules["role"], "registrationSha256": HASH(REGISTER.read_bytes()), "cohorts": cohorts,
            "trailingForecastSha256": receipt["objects"]["forecast.json"], "valuationRulesSha256": HASH(ECONOMICS["REGISTER"].read_bytes())}


def live_release_trailing(row, release):
    latest = row["annualRecords"][0]
    prior_end = release["periods"]["prior"]["end"]
    current_end = release["periods"]["current"]["end"]
    assert latest["end"] < release["periods"]["current"]["start"] and latest["filed"] < release["filing"]["filed"]
    assert latest["start"] < release["periods"]["prior"]["start"] and prior_end < latest["end"]
    current_ytd_days = T["span_days"](latest["end"], current_end) - 1
    prior_ytd_days = T["span_days"](latest["start"], prior_end)
    assert all(240 <= value <= 310 for value in (current_ytd_days, prior_ytd_days))
    assert abs(current_ytd_days - prior_ytd_days) <= 14
    days = T["span_days"](prior_end, current_end) - 1
    assert 345 <= days <= 385 and 345 <= T["span_days"](latest["start"], latest["end"]) <= 385
    ytd = release["yearToDate"]
    earnings = latest["op"] + ytd["current"]["operatingIncome"] - ytd["prior"]["operatingIncome"]
    return {"facts": {"current": {"operatingIncome": earnings, "days": days}},
            "evidence": {"method": "original-annual-plus-earnings-release-ytd",
                         "releaseAccession": release["filing"]["accession"], "annualAccession": latest["accession"],
                         "annualEnd": latest["end"], "currentEnd": current_end, "priorYtdEnd": prior_end,
                         "operatingIncomePieces": [latest["op"], ytd["current"]["operatingIncome"], ytd["prior"]["operatingIncome"]]}}


def live(screen_file, current_trailing, inputs, exhibits, current_book):
    rules = registration()
    recorded = READ(RESEARCH / D["SUMMARY"])
    assert HASH(screen_file.read_bytes()) == recorded["archivedObjects"]["final-screen.json"]
    decision = READ(RESEARCH / "fair-value-company-decision-receipt.json")
    assert HASH(current_book.read_bytes()) == decision["objects"]["company-decisions-2026-11-30.json"]
    trailing_receipt = READ(RESEARCH / "fair-value-trailing-earnings-receipt.json")
    assert HASH(current_trailing.read_bytes()) == trailing_receipt["objects"]["current.json"]
    screen = READ(screen_file)
    trailing = READ(current_trailing)
    decision_book = READ(current_book)
    trailing_rows = {r["issuerId"]: r for r in trailing["rows"]}
    historical = {r["issuerId"]: r for r in decision_book["companies"]}
    model = READ(ECONOMICS["REGISTER"])
    rows = []
    for row in screen["book"]["rows"]:
        earlier = trailing_rows[row["issuerId"]]
        assert all(row[key] == earlier[key] for key in ("issuerId", "price", "securityId", "weight"))
        rows.append(company(row, earlier["accounting"], model, earlier["qualifiedHealthyGrowth"]))
    supplemental_rules = READ(D["REGISTER"])
    reports = {r["issuerId"]: D["build_release"](r, screen, inputs, exhibits) for r in supplemental_rules["reports"]}
    expanded = CURRENT["run"](inputs, inputs / "pins/class-ledger.json", inputs / "pins/spy-sponsor-daily.xlsx", earnings_releases=reports)
    for row in expanded["book"]["rows"]:
        cik = row["issuerId"]
        if cik not in reports or row["filing"]["form"] != "8-K":
            continue
        source = historical[cik]
        assert source["sourceTier"] == "provisional-earnings-release" and source["formationPrice"] == row["price"]
        for h in map(str, HORIZONS):
            assert source["horizons"][h]["forecasts"][OLD_DCF]["horizonPrice"] == row["forecasts"][h][OLD_DCF]
        rows.append({**company(row, live_release_trailing(row, reports[cik]), model, source["healthyGrowth"]),
                     "tier": source["sourceTier"]})
    assert len(rows) == len(historical)
    return {"role": rules["role"], "registrationSha256": HASH(REGISTER.read_bytes()), "formation": screen["formation"],
            "decisionSourceSha256": HASH(current_book.read_bytes()), "rows": rows}


def compare(rows, horizon, index_ratio, control, challengers):
    h = str(horizon)
    refs = READ(V["CALLS"]["REGISTRATION"])
    threshold = 1 - refs["minimumDiscount"]
    quote_factor = (1 + refs["benchmarkRates"][0]) ** horizon / threshold
    groups = {}
    for challenger in challengers:
        methods = tuple(dict.fromkeys((*CONTROLS, control, challenger)))
        subset = [r for r in rows if all(r["forecasts"][h][m] is not None for m in methods)]
        priced = [{**r, "errors": {m: 100 * (r["forecasts"][h][m] - r["actual"]) / r["price"] for m in methods}}
                  for r in subset if r["actual"] is not None]
        calls = T["measure"](rows, h, methods, index_ratio)["counts"]
        largest = max(priced, key=lambda r: r["weight"])["ticker"] if priced else None
        forecasts = {m: [r["ticker"] for r in subset if r["forecasts"][h][m] >= r["price"] * quote_factor]
                     for m in (control, challenger)}
        groups[challenger] = {"eligible": len(rows), "forecastable": len(subset), "matched": len(priced), "calls": calls,
                              "callTickers": forecasts, "errors": T["E"]["summarize"](priced, "errors"),
                              "withoutLargest": T["E"]["summarize"]([r for r in priced if r["ticker"] != largest], "errors")}
    return groups


def evaluate(path, pin, directory, index_file):
    rules = registration()
    assert HASH(path.read_bytes()) == pin
    forecast = READ(path)
    assert forecast["registrationSha256"] == HASH(REGISTER.read_bytes())
    assert forecast["valuationRulesSha256"] == HASH(ECONOMICS["REGISTER"].read_bytes())
    return {"role": rules["role"], "registrationSha256": forecast["registrationSha256"], "forecastSha256": pin,
            **score_windows(forecast["cohorts"], directory, index_file, OLD_DCF, (RECENT_DCF, SMOOTHED_DCF))}


def score_windows(cohorts, directory, index_file, control, challengers):
    samples = V["EXPECTED"]["validation_inputs"](directory)[1]
    index = V["market_path"](index_file)
    windows = []
    for (day, h), (terminal, ratio) in index.items():
        roster = cohorts[day]
        original = samples[day, h]
        V["NORMAL"]["verify_roster"](roster, original["rows"], h)
        marks = {row["ticker"]: value for row, value in original["matched"]}
        qualified = [{**row, "actual": marks.get(row["ticker"])} for row in roster if row["qualifiedHealthyGrowth"]]
        windows.append({"formation": day, "horizon": h, "terminal": terminal,
                        "comparisons": compare(qualified, h, ratio, control, challengers)})
    totals = {}
    for horizon in sorted({row["horizon"] for row in windows}):
        groups = {}
        for challenger in challengers:
            comparisons = [row["comparisons"][challenger] for row in windows if row["horizon"] == horizon]
            metrics = {}
            for field in ("errors", "withoutLargest"):
                usable = [g[field] for g in comparisons if g[field]]
                metrics[field] = {name: {key: statistics.fmean(g[name][key] for g in usable)
                                         for key in ("weightedMaePp", "weightedBiasPp")} for name in usable[0]} if usable else {}
            calls = {}
            for outcome, group in comparisons[0]["calls"].items():
                calls[outcome] = {m: {key: sum(s["calls"][outcome][m][key] for s in comparisons) for key in values}
                                  for m, values in group.items()}
            groups[challenger] = {"windows": len(comparisons), "matched": sum(g["matched"] for g in comparisons),
                                  "forecastable": sum(g["forecastable"] for g in comparisons), **metrics, "calls": calls}
        totals[str(horizon)] = groups
    return {"totals": totals, "windows": windows}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    sub = cli.add_subparsers(dest="command", required=True)
    for mode, params in (("freeze", ("directory", "cash", "facts", "trailing")),
                         ("current", ("screen", "trailing", "inputs", "exhibits", "book"))):
        command = sub.add_parser(mode)
        for name in params:
            command.add_argument(name, type=Path)
    scoring = sub.add_parser("score")
    scoring.add_argument("forecast", type=Path)
    scoring.add_argument("sha")
    scoring.add_argument("directory", type=Path)
    scoring.add_argument("index", type=Path)
    a = cli.parse_args()
    if a.command == "freeze":
        result = freeze(a.directory, a.cash, a.facts, a.trailing)
    elif a.command == "current":
        result = live(a.screen, a.trailing, a.inputs, a.exhibits, a.book)
    else:
        result = evaluate(a.forecast, a.sha, a.directory, a.index)
    print(json.dumps(result, indent=2))
