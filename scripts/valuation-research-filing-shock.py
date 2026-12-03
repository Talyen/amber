"""Test whether an intervening market decline should suppress an earnings-growth uplift."""

import argparse
import json
import runpy
import statistics
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research" / "valuation"
REGISTER = RESEARCH / "fair-value-filing-shock-registration.json"
PRICED = runpy.run_path(str(Path(__file__).with_name("valuation-research-priced-growth.py")))
PRICE = runpy.run_path(str(Path(__file__).with_name("valuation-research-calibrated-september-score.py")))
READ, HASH = PRICED["READ"], PRICED["HASH"]
ZONE = ZoneInfo("America/New_York")


def assess(occurrence, stock, market, rules):
    filing = occurrence["filing"]
    accepted = datetime.fromisoformat(filing["acceptedAt"].replace("Z", "+00:00")).astimezone(ZONE)
    released = max(accepted.date().isoformat(), filing["filed"])
    day = occurrence["formation"]
    days = sorted(day for day, close in stock.items() if close and released <= day <= occurrence["formation"]
                  and (day > accepted.date().isoformat() or accepted.hour < 16) and market.get(day))
    if not days or not stock.get(day) or not market.get(day):
        return {"action": "retain", "reason": "missing-dated-daily-prices"}
    first = days[0]
    ratio = stock[day] / stock[first]
    relative = ratio * market[first] / market[day]
    suppress = ratio <= rules["maximumStockPriceRatio"] and relative <= rules["maximumRelativePriceRatio"]
    return {"action": "suppress" if suppress else "retain", "firstCloseAfterFiling": first,
            "stockChange": ratio - 1, "relativeToMarketChange": relative - 1}


def all_samples(earlier, later, five, march, priced):
    archive = READ(RESEARCH / "fair-value-priced-growth-freeze.json")
    assert HASH(priced.read_bytes()) == archive["objects"]["forecasts.json"]
    model = READ(priced)["formations"]
    forecasts = {row["formation"]: row["rows"] for row in model}
    as_filed = {win["formation"]: {row["issuerId"]: row["filing"] for row in win["roster"]}
                for win in READ(earlier / "windows.json")["windows"]}
    more = READ(five / "forecast.json")
    as_filed[more["formation"]] = {row["issuerId"]: row["filing"] for row in more["included"]}
    for sample in PRICED["panels"](earlier, later, five):
        day, h = sample["date"], str(sample["horizon"])
        values = {row["issuerId"]: row for row in forecasts[day]}
        for row in sample["rows"]:
            pred = values[row["issuerId"]]["forecasts"]
            yield {"formation": day, "horizon": int(h), "ticker": row["ticker"], "quote": row["price"],
                   "filing": as_filed[day][row["issuerId"]], "weight": row["weight"],
                   "observed": sample["observed"].get(row["issuerId"]), "pricedGrowth": pred["growthHurdle"][h],
                   "fixed10": pred["fixed10"][h]}

    forecast_path = march / "forecast.json"
    archive = READ(RESEARCH / "fair-value-march-2020-seven-year-freeze.json")
    assert HASH(forecast_path.read_bytes()) == archive["objects"]["forecast.json"]
    frozen = READ(forecast_path)
    outcome = READ(RESEARCH / "fair-value-march-2020-interim-score.json")
    assert outcome["forecastSha256"] == archive["objects"]["forecast.json"]
    for window in outcome["windows"]:
        end = {row["ticker"]: row["actual"] for row in window["paired"]}
        n = window["years"]
        for row in frozen["included"]:
            pred = row["forecasts"][str(n)]
            yield {"formation": outcome["formation"], "horizon": n, "ticker": row["ticker"], "quote": row["formationClose"],
                   "filing": row["filing"], "weight": row["spyHoldingValue"], "observed": end.get(row["ticker"]),
                   "pricedGrowth": pred["pricedGrowth"], "fixed10": pred["fixed10"]}


def summarize(sample):
    matched = [row for row in sample if row["observed"] is not None]
    weight = sum(row["weight"] for row in matched)
    metrics = {}
    for key in ("fixed10", "pricedGrowth", "pricedGrowthWithGuard"):
        residuals = [(100 * (row[key] - row["observed"]) / row["quote"], row["weight"]) for row in matched]
        metrics[key] = {"maePp": sum(abs(e) * w for e, w in residuals) / weight,
                        "rmsePp": (sum(e * e * w for e, w in residuals) / weight) ** 0.5}
    return {"n": len(matched), "metrics": metrics,
            "changed": [{k: r[k] for k in ("ticker", "observed", "pricedGrowth", "pricedGrowthWithGuard", "marketSignal")}
                        for r in sample if r["pricedGrowth"] != r["fixed10"]]}


def experiment(earlier, later, five, march, priced, sources):
    settings = READ(REGISTER)
    urls = READ(sources / "source-urls.json")
    market, _ = PRICE["chart_data"](sources / "SPY.json")
    cache = {}
    grouped = {}
    for case in all_samples(earlier, later, five, march, priced):
        ticker = case["ticker"]
        key = (case["formation"], case["horizon"])
        if case["fixed10"] != case["pricedGrowth"]:
            if ticker not in cache:
                cache[ticker], _ = PRICE["chart_data"](sources / (ticker + ".json"))
            case["marketSignal"] = assess(case, cache[ticker], market, settings["rule"])
        else:
            case["marketSignal"] = {"action": "retain", "reason": "no-company-uplift"}
        case["pricedGrowthWithGuard"] = case["fixed10"] if case["marketSignal"]["action"] == "suppress" else case["pricedGrowth"]
        grouped.setdefault(key, []).append(case)
    reports = [{"formation": formation, "horizon": horizon, **summarize(grouped[(formation, horizon)])}
               for formation, horizon in sorted(grouped)]
    dates = sorted({row["formation"] for row in reports})
    scores = {method: {metric: statistics.fmean(statistics.fmean(row["metrics"][method][metric] for row in reports
                   if row["formation"] == formation) for formation in dates) for metric in ("maePp", "rmsePp")}
              for method in ("fixed10", "pricedGrowth", "pricedGrowthWithGuard")}
    return {"role": "development-filing-shock-comparison", "registrationSha256": HASH(REGISTER.read_bytes()), "equalFormation": scores,
            "coveredFormations": len(dates), "reports": reports,
            "sources": {name: {"url": url, "sha256": HASH((sources / name).read_bytes())} for name, url in urls.items()},
            "limitation": settings["limitation"]}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    for name in ("earlier", "later", "five", "march", "priced", "sources"):
        cli.add_argument(name, type=Path)
    args = cli.parse_args()
    print(json.dumps(experiment(args.earlier, args.later, args.five, args.march, args.priced, args.sources), indent=2))
