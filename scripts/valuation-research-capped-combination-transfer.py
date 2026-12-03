"""Check capped valuation combinations on distinct historical formation dates."""

import argparse
import json
import math
from pathlib import Path
import runpy
import statistics

SCRIPTS = Path(__file__).resolve().parent
COMBINATION = runpy.run_path(str(SCRIPTS / "valuation-research-company-combinations.py"))
BROAD = COMBINATION["BROAD"]
RESEARCH = BROAD["RESEARCH"]
REGISTER = RESEARCH / "fair-value-capped-transfer-registration.json"
READ, HASH = BROAD["READ"], BROAD["HASH"]
LEAD, GROWTH, BLEND = BROAD["LEAD"], BROAD["GARP"], BROAD["BLEND"]
QUARTER = COMBINATION["QUARTER"]
CONTROLS = ("fixed8", "fixed10", LEAD)


def prepared(row, h, candidates):
    frozen = row["forecasts"][str(h)]
    base = frozen[LEAD]
    revision = frozen[GROWTH] - base
    values = {m: frozen[m] for m in (*CONTROLS, GROWTH)}
    values[BLEND] = statistics.fmean((base, frozen[GROWTH]))
    values[QUARTER] = base + 0.25 * revision
    for name, spec in candidates.items():
        limit = row["price"] * spec["adjustmentCapAsShareOfFormationPrice"]
        position = min(limit, max(-limit, revision * spec["growthWeight"]))
        values[name] = base + position
    return row | {"forecasts": {str(h): values}}


def same_security(left, right):
    return all(left[k] == right[k] for k in ("price", "securityId", "issuerId", "ticker", "weight"))


def transferred(outcomes, earnings, forecasts, rules):
    scope = rules["horizon"]
    for window in outcomes["windows"]:
        start = window["formation"]
        if window["horizon"] != scope or start not in rules["extraFormations"]:
            continue
        end = window["terminal"]
        source = {r["securityId"]: r for r in earnings["cohorts"][start]}
        valuations = {r["securityId"]: r for r in forecasts["cohorts"][start]}
        observations = {r["securityId"]: r for r in window["included"]}
        assert len(observations) == len(window["included"])
        assert set(observations) <= source.keys() <= valuations.keys()
        company_rows, marks = [], {}
        for sid, row in source.items():
            original = valuations[sid]
            assert same_security(row, original) and original["health"]["pass"] and not original["excludedBeforeValuation"]
            g = original["forecasts"][str(scope)][GROWTH]
            assert g == row["horizons"][str(scope)]["originalPriceEstimate"]
            actual = observations.get(sid)
            if actual:
                assert same_security(row, actual) and row["startShares"] == actual["startShares"]
            cap = row["price"] * row["startShares"]
            assert math.isfinite(cap) and cap > 0
            company_rows.append(original | {"weight": cap, "eligible": True})
            marks[sid] = {"formationClose": row["price"], "marketCap": cap,
                          "observed": {str(scope): actual["actualPrice"] if actual else None}}
        yield start, end, company_rows, marks


def results(windows, index, rules):
    h = rules["horizon"]
    names = rules["candidates"]
    methods = (*CONTROLS, GROWTH, BLEND, QUARTER, *names)
    reports = {str(cap): [] for cap in rules["capitalizationCutsUsd"]}
    for start, end, rows, marks in windows:
        for cap in rules["capitalizationCutsUsd"]:
            picked = [prepared(r, h, names) for r in rows if r["eligible"] and r["weight"] >= cap]
            def metrics(values):
                return BROAD["matched_metrics"](values, marks, h, index[end] / index[start], methods=methods)
            summary = metrics(picked)
            reports[str(cap)].append({"formation": start, "terminal": end,
                                      "matched": summary["matched"], "eligible": summary["eligible"],
                                      "matchedEligibleWeightShare": summary["matchedEligibleWeightShare"],
                                      "majorIndexWinners": summary["majorIndexWinners"],
                                      "metrics": summary["metrics"], "withoutLargest": summary["withoutLargest"],
                                      "withoutNvidia": metrics([r for r in picked if r["ticker"] != "NVDA"])["metrics"],
                                      "calls": summary["calls"], "rankingAuc": summary["winnerRankedAboveOther"]})
    return {cap: aggregate(members, methods, names) for cap, members in reports.items()}


def aggregate(windows, methods, names):
    aggregate = {}
    for shape in ("metrics", "withoutLargest", "withoutNvidia"):
        aggregate[shape] = {m: {"maePp": statistics.fmean(s[shape][m]["maePp"] for s in windows),
                                "rmsePp": math.sqrt(statistics.fmean(s[shape][m]["rmsePp"] ** 2 for s in windows))}
                            for m in methods}
    combined = aggregate["metrics"]
    better = {name: all(combined[name][stat] < min(combined[ref][stat] for ref in CONTROLS)
                        for stat in ("maePp", "rmsePp")) for name in names}
    return {"windows": windows, "matched": sum(w["matched"] for w in windows),
            "majorIndexWinners": sum(w["majorIndexWinners"] for w in windows),
            "equalDateAverage": aggregate, "beatsBothErrorsForAllControls": better,
            "calls": {m: {f: sum(w["calls"][m][f] for w in windows) for f in ("hits", "resolved", "unresolved")} for m in methods}}


def run(path):
    rules = READ(REGISTER)
    for filename, pin in rules["inputs"].items():
        assert HASH((path / filename).read_bytes()) == pin, filename
    index = BROAD["V"]["market_closes"](path / "sp500.csv")
    transfer_windows = list(transferred(READ(path / "independent-formation-prices.json"),
                                        READ(path / "independent-formation-earnings.json"),
                                        READ(path / "independent-formation-forecasts.json"), rules))
    assert {day for day, *_ in transfer_windows} == set(rules["extraFormations"])
    combination_rules = READ(COMBINATION["REGISTRATION"])
    broad = COMBINATION["read_sources"](path / "broad", combination_rules)
    prior_windows = [(start, end, rows, marks)
                     for start, end, h, _, rows, marks in COMBINATION["price_windows"](broad)
                     if h == rules["horizon"]]
    assert not {day for day, *_ in prior_windows} & set(rules["extraFormations"])
    forward = COMBINATION["READ"](path / "broad" / "december-forecast.json")
    future = combination_rules["future"]
    assert forward["formation"] == future["formation"]
    assert forward["terminal"] == future["terminal"]
    frozen = [prepared(row, future["horizon"], rules["candidates"])
              for row in forward["rows"] if row["eligible"] and row["weight"] >= min(rules["capitalizationCutsUsd"])]
    base_keys = ("issuerId", "securityId", "price", "weight", "forecasts")
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "scope": rules["scope"],
            "originalDevelopmentDates": results(prior_windows, index, rules),
            "additionalDates": results(transfer_windows, index, rules),
            "allDatedWindows": results(prior_windows + transfer_windows, index, rules),
            "forwardForecasts": {"formation": future["formation"], "horizon": future["horizon"],
                                 "terminal": future["terminal"], "scheduledCloseUtc": future["scheduledCloseUtc"],
                                 "originalForecastSha256": combination_rules["objects"]["december-forecast.json"],
                                 "forecasts": list(frozen[0]["forecasts"][str(future["horizon"])]),
                                 "rows": [{k: row[k] for k in base_keys} for row in frozen]}}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("inputs", type=Path)
    args = parser.parse_args()
    print(json.dumps(run(args.inputs), indent=2, sort_keys=True, allow_nan=False))
