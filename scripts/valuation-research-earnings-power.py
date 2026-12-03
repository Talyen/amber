"""Freeze earnings-power forecasts and score the common historical price sample."""

import argparse
import hashlib
import json
import math
import runpy
from datetime import date, datetime
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research" / "valuation"
REGISTRATION = RESEARCH / "fair-value-earnings-power-registration.json"
HORIZONS = (3, 5, 7)


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def parse(path):
    return json.loads(path.read_bytes())


def unique_fact(rows, span):
    values = {row["val"] for row in rows if (row["start"], row["end"]) == span}
    return next(iter(values)) if len(values) == 1 else None


def comparable_facts(data, filing, formation):
    accepted = filing.get("acceptedAt")
    accepted_day = (datetime.fromisoformat(accepted.replace("Z", "+00:00")).astimezone(ZoneInfo("America/New_York")).date().isoformat()
                    if accepted else filing["filed"])
    source_days = {filing["filed"], accepted_day}
    by_tag = {tag: [fact for fact in facts if fact["accn"] == filing["accession"]
                  and fact.get("start") and fact["filed"] in source_days and fact["filed"] <= formation]
              for tag, facts in data["facts"].items()}
    income = by_tag.pop("OperatingIncomeLoss")
    low, high = (70, 110) if filing["form"].removesuffix("/A") == "10-Q" else (330, 400)
    def days(span):
        return (date.fromisoformat(span[1]) - date.fromisoformat(span[0])).days + 1

    eligible = {(row["start"], row["end"]) for row in income
                if low <= days((row["start"], row["end"])) <= high}
    latest = [span for span in eligible if span[1] == filing["periodEnd"]]
    if len(latest) != 1:
        return None
    current, = latest
    same = []
    for earlier in eligible:
        shifts = [(date.fromisoformat(now) - date.fromisoformat(then)).days for now, then in zip(current, earlier)]
        if all(345 <= shift <= 385 for shift in shifts):
            same.append((sum(abs(shift - 365) for shift in shifts), earlier))
    if not same:
        return None
    same.sort()
    if len(same) > 1 and same[0][0] == same[1][0]:
        return None
    previous = same[0][1]
    active_income, prior_income = (unique_fact(income, span) for span in (current, previous))
    if active_income is None or prior_income is None:
        return None
    for tag, rows in by_tag.items():
        active_revenue, prior_revenue = (unique_fact(rows, span) for span in (current, previous))
        if active_revenue is not None and prior_revenue is not None and active_revenue > 0 and prior_revenue > 0:
            return {"revenueTag": tag, "current": dict(start=current[0], end=current[1], days=days(current),
                    revenue=active_revenue, operatingIncome=active_income),
                    "prior": dict(start=previous[0], end=previous[1], days=days(previous),
                                  revenue=prior_revenue, operatingIncome=prior_income)}
    return None


def signals(values, model):
    if values is None:
        return None
    now, old = (values[key] for key in ("current", "prior"))
    limit = model["oneYearLogGrowthBound"]
    def bound(log_growth):
        return max(-limit, min(limit, log_growth))

    def margin(period):
        return max(model["marginFloor"], period["operatingIncome"] / period["revenue"])

    return {"revenueGrowth": bound(math.log((now["revenue"] / now["days"]) / (old["revenue"] / old["days"]))),
            "marginGrowth": bound(math.log(margin(now) / margin(old)))}


def weighted_center(rows):
    measured = [row for row in rows if row["signals"] is not None]
    matched_cap = sum(row["marketCap"] for row in measured)
    assert matched_cap > 0
    return {key: sum(row["marketCap"] * row["signals"][key] for row in measured) / matched_cap
            for key in ("revenueGrowth", "marginGrowth")}


def project(price, item, center, model):
    revenue = item["revenueGrowth"] - center["revenueGrowth"] if item else 0
    margin = item["marginGrowth"] - center["marginGrowth"] if item else 0
    change = model["currentGrowthWeight"] * (revenue + model["marginGrowthWeight"] * margin)
    return {str(h): price * (1 + model["baseGrowth"]) ** h *
            math.exp(change * sum(model["annualPersistence"] ** year for year in range(h)))
            for h in HORIZONS}


def freeze(windows_path, source):
    registry = parse(REGISTRATION)
    raw = windows_path.read_bytes()
    windows = json.loads(raw)["windows"]
    formation_results = []
    # Outcomes in the original roster packet play no role in the forecast.
    for window in windows:
        rows = []
        for row in window["roster"]:
            path = source / (row["issuerId"] + ".json")
            data = parse(path)
            assert data["cik"] == row["issuerId"] and row["marketCap"] >= registry["minimumMarketCapUsd"]
            facts = comparable_facts(data, row["filing"], window["formation"])
            rows.append({"issuerId": row["issuerId"], "ticker": row["ticker"], "marketCap": row["marketCap"],
                         "formationClose": row["formationClose"], "filing": row["filing"]["accession"],
                         "sourceSha256": digest(path.read_bytes()), "originalSha256": data["originalSha256"],
                         "facts": facts, "signals": signals(facts, registry["model"])})
        assert len({row["issuerId"] for row in rows}) == len(rows)
        center = weighted_center(rows)
        for row in rows:
            row["estimates"] = project(row["formationClose"], row["signals"], center, registry["model"])
        formation_results.append({"formation": window["formation"], "center": center, "issuers": rows})
    return {"role": "development-earnings-power-forecasts", "registrationSha256": digest(REGISTRATION.read_bytes()),
            "rosterPacketSha256": digest(raw), "formations": formation_results}


def later_marks(roster, sources):
    old = parse(RESEARCH / "fair-value-calibrated-september-score.json")
    mega = parse(RESEARCH / "fair-value-megacap-score.json")
    # The existing price qualification covers the exact same sample.
    assert digest((RESEARCH / "fair-value-calibrated-september-score.json").read_bytes()) == mega["previousScoreSha256"]
    price = runpy.run_path(str(ROOT / "scripts/valuation-research-calibrated-september-score.py"))
    mark_tables = []
    for file, (filer, series, _) in price["SOURCES"].items():
        path = sources / file
        assert digest(path.read_bytes()) == old["sources"][file]["sha256"]
        mark_tables.append(price["fund_marks"](path, filer, series, old["terminal"]))
    marks = {row["ticker"]: row["observedPriceOnFormationShareBasis"] for row in mega["additionalCases"]}
    for row in roster:
        ticker = row["ticker"]
        if ticker in marks or ticker in old["withheld"]:
            continue
        path = sources / (ticker + ".json")
        assert digest(path.read_bytes()) == old["sources"][path.name]["sha256"]
        closes, events = price["chart_data"](path)
        assert not any(old["formation"] < day <= old["terminal"] for day in events)
        first, second = [table[row["securityId"].removeprefix("ISIN:")] for table in mark_tables]
        assert abs(first - second) < 0.01 and abs(first - closes[old["terminal"]]) < 0.01
        assert abs(closes[old["formation"]] - row["formationClose"]) < 0.01
        marks[ticker] = first
    actual = {row["issuerId"]: marks[row["ticker"]] for row in roster if row["ticker"] in marks}
    assert len(actual) == mega["paired"] and math.isclose(
        sum(row["marketCap"] for row in roster if row["issuerId"] in actual), mega["marketCap"])
    return actual


def evaluate(windows_path, forecast_path, sources):
    registry = parse(REGISTRATION)
    forecast = parse(forecast_path)
    assert forecast["registrationSha256"] == digest(REGISTRATION.read_bytes())
    raw = windows_path.read_bytes()
    assert forecast["rosterPacketSha256"] == digest(raw)
    windows = json.loads(raw)["windows"]
    receipts = []
    for window, forecasts in zip(windows, forecast["formations"]):
        assert window["formation"] == forecasts["formation"]
        horizon = window["horizon"]
        former = later_marks(window["roster"], sources) if window["formation"] == "2023-09-29" else {
            row["issuerId"]: row["observed"] for row in window["roster"] if row["observed"] is not None}
        roster = forecasts["issuers"]
        largest = max(roster, key=lambda row: row["marketCap"])["issuerId"]
        paired = []
        for row in roster:
            if row["issuerId"] not in former:
                continue
            price, observed = row["formationClose"], former[row["issuerId"]]
            estimates = {"fixed8": price * (1 + registry["controls"][0]) ** horizon,
                         "fixed10": price * (1 + registry["controls"][1]) ** horizon,
                         "earningsPower": row["estimates"][str(horizon)]}
            errors = {key: 100 * (estimate - observed) / price for key, estimate in estimates.items()}
            paired.append({**row, "observed": observed, "estimates": estimates, "errors": errors})

        def summarize(rows):
            cap = sum(row["marketCap"] for row in rows)
            def metric(error):
                return {key: sum(row["marketCap"] * error(row["errors"][key]) for row in rows) / cap
                        for key in ("fixed8", "fixed10", "earningsPower")}

            return {"n": len(rows), "cap": cap, "maePp": metric(abs),
                    "signedMeanErrorPp": metric(lambda x: x),
                    "rmsePp": {key: math.sqrt(value) for key, value in metric(lambda x: x * x).items()}}

        primary = summarize(paired)
        if window["formation"] == "2023-09-29":
            pinned = parse(RESEARCH / "fair-value-megacap-score.json")["combinedMaePp"]
            assert all(math.isclose(primary["maePp"][key], pinned[key]) for key in ("fixed8", "fixed10"))
        receipts.append({"formation": window["formation"], "through": window["through"], "horizon": horizon,
                         "signalCapFraction": sum(row["marketCap"] for row in roster if row["signals"] is not None) /
                         sum(row["marketCap"] for row in roster), "primary": primary,
                         "withoutLargestIssuer": summarize([row for row in paired if row["issuerId"] != largest]),
                         "megaCapCases": [{key: row[key] for key in ("ticker", "observed", "estimates", "errors", "signals")}
                                          for row in paired if row["ticker"] in ("NVDA", "GOOGL")]})
    if len(receipts) != len(windows) or len(receipts) != len(forecast["formations"]):
        raise ValueError("Forecast formation coverage changed.")
    return {"role": "development-earnings-power-price-comparison", "forecastSha256": digest(forecast_path.read_bytes()),
            "equalFormationMaePp": {group: {method: sum(row[group]["maePp"][method] for row in receipts) / len(receipts)
                                            for method in ("fixed8", "fixed10", "earningsPower")}
                                    for group in ("primary", "withoutLargestIssuer")},
            "formations": receipts, "limitation": "Overlapping retrospective development windows. Seven-year forecasts exist before any seven-year result, and there is only one qualified five-year window in this price sample."}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("windows", type=Path)
    sub = cli.add_subparsers(dest="operation", required=True)
    predict = sub.add_parser("freeze")
    predict.add_argument("facts", type=Path)
    score = sub.add_parser("score")
    score.add_argument("forecast", type=Path)
    score.add_argument("later_sources", type=Path)
    args = cli.parse_args()
    result = freeze(args.windows, args.facts) if args.operation == "freeze" else evaluate(args.windows, args.forecast, args.later_sources)
    print(json.dumps(result, indent=2))
