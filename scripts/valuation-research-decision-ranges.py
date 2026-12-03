"""Estimate company price ranges from observed relative-price forecast errors."""

import argparse
from collections import defaultdict
import json
from pathlib import Path
import runpy

HERE = Path(__file__).resolve().parent
CAPS = runpy.run_path(str(HERE / "valuation-research-capped-combination-transfer.py"))
BROAD, COMBINATION, READ, HASH = (CAPS[k] for k in ("BROAD", "COMBINATION", "READ", "HASH"))
RESEARCH = CAPS["RESEARCH"]
SNAPSHOT = RESEARCH / "company-decisions-2026-11-30.json"
MODEL = "equalBlendCappedAt40Pct"
REGISTRATION = RESEARCH / "fair-value-decision-ranges-registration.json"


def verified(path, digest):
    assert HASH(path.read_bytes()) == digest, path
    return READ(path)


def cohort_values(rows, marks, horizon, ratio, reference, cap, candidates):
    values = []
    for row in rows:
        if not row["eligible"] or row["weight"] < cap:
            continue
        prepared = CAPS["prepared"](row, horizon, candidates)
        model_prices = prepared["forecasts"][str(horizon)]
        value = model_prices[MODEL]
        observed = marks[row["securityId"]]["observed"][str(horizon)]
        values.append({"name": row["ticker"], "securityId": row["securityId"], "issuerId": row["issuerId"],
                       "price": row["price"], "estimate": value,
                       "weight": row["weight"], "observed": observed, "indexRatio": ratio, "forecasts": model_prices,
                       "relativeActualToForecast": None if observed is None else observed / value * (1 + reference) ** horizon / ratio})
    return values


def make_cohort(day, terminal, horizon, values):
    assert len({r["name"] for r in values}) == len(values), (day, horizon)
    eligible_weight = sum(r["weight"] for r in values)
    paired = [r for r in values if r["relativeActualToForecast"] is not None]
    return {"formation": day, "terminal": terminal, "horizon": horizon, "eligible": len(values),
            "weightCoverage": sum(row["weight"] for row in paired) / eligible_weight, "paired": paired,
            "unresolved": [r for r in values if r["relativeActualToForecast"] is None]}


def modern_cohorts(directory, march, reference, cap, candidates):
    cfg = READ(CAPS["REGISTER"])
    for filename, pin in cfg["inputs"].items():
        assert HASH((directory / filename).read_bytes()) == pin, filename
    market = BROAD["V"]["market_closes"](directory / "sp500.csv")
    prices, earnings, forecasts = (READ(directory / f"independent-formation-{name}.json")
                                    for name in ("prices", "earnings", "forecasts"))
    raw = COMBINATION["read_sources"](directory / "broad", READ(COMBINATION["REGISTRATION"]))
    # On repeated dates take the broader admissible panel, based on formation
    # membership alone. Keep every missing outcome in the coverage denominator.
    saved = {}
    samples = [(s, e, h, rows, marks) for s, e, h, _, rows, marks in COMBINATION["price_windows"](raw)]
    for h in (3, 5):
        transfer = cfg | {"horizon": h, "extraFormations": list(earnings["cohorts"])}
        samples.extend((s, e, h, rows, marks) for s, e, rows, marks in CAPS["transferred"](prices, earnings, forecasts, transfer))
    march_pins = READ(RESEARCH / "fair-value-broad-march-2020-freeze.json")
    book = verified(march / "forecast.json", march_pins["objects"]["forecast.json"])
    outcome = verified(march / "five-year-rehearsal.json", march_pins["historicalFiveYearRehearsal"]["objects"]["five-year-rehearsal.json"])
    assert HASH((march / "forecast.json").read_bytes()) == outcome["forecastSha256"]
    cases = {r["securityId"]: r for r in outcome["cases"]}
    rows = [r | {"ticker": cases.get(r["securityId"], {}).get("ticker") or r["securityId"]} for r in book["rows"]]
    marks = {sid: {"observed": {"5": r["observedPrice"]}} for sid, r in cases.items()}
    samples.append((book["formation"], outcome["terminal"], 5, rows, marks))
    for day, end, horizon, rows, prices in samples:
        values = cohort_values(rows, prices, horizon, market[end] / market[day], reference, cap, candidates)
        if values and len(values) > saved.get((day, horizon), {}).get("eligible", 0):
            saved[day, horizon] = make_cohort(day, end, horizon, values)
    return list(saved.values())


def legacy_cohorts(old, crisis, reference, cap):
    pins = READ(RESEARCH / "fair-value-seven-year-diluted-shares-receipt.json")["objects"]
    report = verified(old / "report.json", pins["report.json"])
    index_file = old / "^GSPC.json"
    assert HASH(index_file.read_bytes()) == pins["^GSPC.json"]
    index, _ = runpy.run_path(str(HERE / "valuation-research-calibrated-september-score.py"))["chart_data"](index_file)
    read_crisis = READ(RESEARCH / "fair-value-crisis-seven-year-receipt.json")["objects"]
    crisis_report = verified(crisis / "score.json", read_crisis["score.json"])
    crisis_forecast = verified(crisis / "forecast.json", read_crisis["forecast.json"])
    observed = {r["ticker"]: r["terminal"] for r in crisis_report["coverage"]}
    cases = {r["ticker"]: {"capitalizationProxy": r["capitalizationProxy"], "formationPrice": r["price"],
                           "observed": observed[r["ticker"]], "forecasts": r["forecasts"]["7"]}
             for r in crisis_forecast["forecast"]["rows"] if r["positiveRevenueGrowth"]}
    windows = [(w["formation"], w["terminal"], w["evidence"], index[w["terminal"]] / index[w["formation"]])
               for w in report["windows"]]
    windows.append((crisis_report["formation"], crisis_report["terminal"], cases, crisis_report["marketPriceRatio"]))
    for day, terminal, candidates, market in windows:
        values = []
        for name, row in candidates.items():
            if row["capitalizationProxy"] >= cap:
                estimate, observed = row["forecasts"][MODEL], row["observed"]
                values.append({"name": name, "estimate": estimate, "observed": observed, "indexRatio": market,
                               "price": row["formationPrice"], "weight": row["capitalizationProxy"], "forecasts": row["forecasts"],
                               "relativeActualToForecast": None if observed is None else observed / estimate * (1 + reference) ** 7 / market})
        yield make_cohort(day, terminal, 7, values)


def quantile(windows, level):
    observed = []
    for window in windows:
        weight = sum(row["weight"] for row in window["paired"])
        observed.extend((row["relativeActualToForecast"], row["weight"] / weight) for row in window["paired"])
    if not observed:
        return None
    running = 0
    for value, weight in sorted(observed):
        running += weight
        if running >= level * len(windows):
            return value
    raise ValueError("Quantile outside range")


def test_dates(windows, levels, reference, discount, *, prior_only):
    results = []
    for held in windows:
        training = [w for w in windows if (w["terminal"] < held["formation"] if prior_only else w is not held) and w["paired"]]
        if not training or not held["paired"]:
            continue
        low, high = [quantile(training, q) for q in levels]
        price_hurdle = (1 + reference) ** held["horizon"] / (1 - discount)
        inside, weight, winners, calls, hits = 0, 0, 0, [0, 0], [0, 0]
        for row in held["paired"]:
            covered = low <= row["relativeActualToForecast"] <= high
            inside += covered * row["weight"]
            weight += row["weight"]
            winner = row["observed"] / row["price"] > row["indexRatio"] / (1 - discount)
            winners += winner
            for j, multiplier in enumerate((1, low)):
                signal = row["estimate"] * multiplier >= row["price"] * price_hurdle
                calls[j] += signal
                hits[j] += signal and winner
        results.append({"formation": held["formation"], "calibrationDates": len(training), "marketWeightedCoverage": inside / weight,
                        "matched": len(held["paired"]), "majorIndexWinners": winners,
                        "base": {"calls": calls[0], "hits": hits[0]},
                        "historicalDownside": {"calls": calls[1], "hits": hits[1]}})
    return results


def run(directory, march, old, crisis):
    rules = READ(REGISTRATION)
    book = verified(SNAPSHOT, rules["snapshotSha256"])
    reference, discount = book["benchmarkRates"][0], book["discount"]
    caps = READ(CAPS["REGISTER"])["candidates"]
    groups = defaultdict(list)
    for row in modern_cohorts(directory, march, reference, rules["modernMinimumCapitalization"], caps) + list(
            legacy_cohorts(old, crisis, reference, rules["olderMinimumCapitalization"])):
        if row["paired"]:
            groups[row["horizon"]].append(row)
    reports = {}
    levels = rules["quantiles"]
    for h, windows in sorted(groups.items()):
        windows.sort(key=lambda w: w["formation"])
        factors = [quantile(windows, level) for level in levels]
        cap = rules["olderMinimumCapitalization"] if h == 7 else rules["modernMinimumCapitalization"]
        reports[h] = {"multipliers": factors, "minimumCapitalization": cap,
                      "formationDates": len(windows), "matched": sum(len(w["paired"]) for w in windows),
                      "distinctTickers": len({r["name"] for w in windows for r in w["paired"]}),
                      "earlierDatesOnly": test_dates(windows, levels, reference, discount, prior_only=True),
                      "oneDateHeldOut": test_dates(windows, levels, reference, discount, prior_only=False),
                      "evidence": [{k: v for k, v in w.items() if k not in ("paired", "unresolved")} | {"matched": len(w["paired"])} for w in windows]}
    return {"role": rules["role"], "registrationSha256": HASH(REGISTRATION.read_bytes()),
            "snapshotSha256": rules["snapshotSha256"], "formation": book["formation"], "model": MODEL,
            "referenceRate": reference, "quantiles": levels, "horizons": reports}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for label in ("capped", "march", "diluted", "crisis"):
        parser.add_argument(label, type=Path)
    args = parser.parse_args()
    print(json.dumps(run(args.capped, args.march, args.diluted, args.crisis), indent=2, allow_nan=False))
