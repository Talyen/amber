"""Fit operating forecasts using pre-2010 filings, then replay them on recent companies."""

import argparse
from collections import Counter
from datetime import date, timedelta
import json
import math
from pathlib import Path
import runpy
import statistics

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research/valuation"
REGISTER = RESEARCH / "fair-value-era-trained-earnings-registration.json"
OLD = runpy.run_path(str(Path(__file__).with_name("valuation-research-september-2003-formation.py")))
ENDPOINT = runpy.run_path(str(Path(__file__).with_name("valuation-research-operating-endpoint.py")))
READ, HASH = OLD["READ"], OLD["HASH"]
V = ENDPOINT["V"]
MODEL = "eraTrainedSalesAndMargins"


def business_inputs(current, prior, initial_period_days=365, prior_period_days=365):
    sales = [report["revenue"] / days for report, days in ((current, initial_period_days), (prior, prior_period_days))]
    earnings = [report["operatingIncome"] / days for report, days in ((current, initial_period_days), (prior, prior_period_days))]
    return {"sales": statistics.fmean(sales), "salesGrowth": math.log(sales[0] / sales[1]),
            "margin": sum(earnings) / sum(sales)}


def clipped(value, limits):
    return max(limits[0], min(limits[1], value))


def fit_slope(observations, x, y, penalty):
    weight_sum = sum(row["weight"] for row in observations)
    def average(get):
        return sum(row["weight"] * get(row) for row in observations) / weight_sum

    x_mean, y_mean = average(x), average(y)
    variance = average(lambda row: (x(row) - x_mean) ** 2)
    covariance = average(lambda row: (x(row) - x_mean) * (y(row) - y_mean))
    slope = clipped(covariance / (variance + penalty), (0, 1))
    return {"intercept": y_mean - slope * x_mean, "slope": slope}


def earnings_ratio(start, fitted, horizon, limits):
    sales, margin = fitted["sales"], fitted["margin"]
    annual = sales["intercept"] + sales["slope"] * clipped(start["salesGrowth"], limits)
    end_margin = margin["intercept"] + margin["slope"] * start["margin"]
    return math.exp(annual * horizon) * end_margin / start["margin"]


def read_endpoint(cik, h, endpoint, period, market, indices):
    key = f"{cik}-{h}"
    match = indices.get(key)
    file = market / (key + ".txt.gz")
    if not match or not file.exists():
        return None, "missing-original-annual-filing"
    name = {**match, "name": match["issuerName"]}
    try:
        sic, actual_period, accepted, statement, digest = OLD["checked_filing"](file, name, endpoint)
    except (AssertionError, ValueError):
        return None, "filing-identity-or-clock-unverified"
    if 6000 <= sic < 6800 or 4900 <= sic < 5000:
        return None, "business-scope-changed"
    expected = date.fromisoformat(period) + timedelta(days=round(365.2425 * h))
    if abs((actual_period - expected).days) > 12:
        return None, "incomparable-fiscal-period"
    if statement is None:
        return None, "incomparable-income-statement"
    document, table, fields = statement
    if not {"revenue", "operatingIncome"} <= fields.keys():
        return None, "comparable-operating-income-missing"
    def annual(position):
        return {k: v[0][position] for k, v in fields.items()}
    return {**business_inputs(annual(0), annual(1)), "period": actual_period.isoformat(), "accession": Path(match["url"]).stem,
            "filed": match["filed"], "sha256": digest, "url": match["url"], "acceptedEastern": accepted,
            "statement": {"documentType": document, "table": table, "fields": fields}}, None


def train(formation_file, index_path, market):
    rules = READ(REGISTER)
    roster = READ(formation_file)
    assert roster["formation"] == rules["legacyFormation"]
    assert roster["sourceFiledAt"] <= roster["formation"]
    assert len(roster["rows"]) == rules["largestHoldingPositions"]
    assert all(max(rules["legacyEndpoints"].values()) < reserve["from"] for reserve in READ(RESEARCH / "history.json")["reservations"].values()
               if reserve["status"] != "spent")
    indices = READ(index_path)
    eligible = [row for row in roster["rows"] if row.get("reason") is None]
    result = {}
    for h, endpoint in rules["legacyEndpoints"].items():
        horizon = int(h)
        samples, missing = [], []
        for row in eligible:
            assert row["filed"] <= roster["formation"]
            target, reason = read_endpoint(row["cik"], horizon, endpoint, row["period"], market, indices)
            if reason:
                missing.append({k: row[k] for k in ("cik", "name", "weight")} | {"reason": reason})
                continue
            start = business_inputs(row["current"], row["prior"])
            samples.append({k: row[k] for k in ("cik", "name", "weight")} |
                           {"start": start, "target": target,
                            "annualRevenueGrowth": math.log(target["sales"] / start["sales"]) / horizon})
        if not samples:
            raise ValueError(f"No original filings qualified at {horizon} years.")
        limit = rules["relativeSalesGrowthBounds"]
        fitted = {"sales": fit_slope(samples, lambda r: clipped(r["start"]["salesGrowth"], limit),
                                     lambda r: r["annualRevenueGrowth"], rules["ridgeSlopePenalty"]),
                  "margin": fit_slope(samples, lambda r: r["start"]["margin"],
                                       lambda r: r["target"]["margin"], rules["ridgeSlopePenalty"])}
        for row in samples:
            start, target = row["start"], row["target"]
            row["actualEarningsRatio"] = target["sales"] * target["margin"] / (start["sales"] * start["margin"])
            row["forecastEarningsRatio"] = earnings_ratio(start, fitted, horizon, limit)
        total_weight = sum(row["weight"] for row in eligible)
        matched_weight = sum(row["weight"] for row in samples)
        result[h] = {"model": fitted, "eligible": len(eligible), "matched": len(samples), "matchedWeightShare": matched_weight / total_weight,
                     "terminal": endpoint, "paired": samples, "missing": missing}
    return {"role": rules["role"], "registrationSha256": HASH(REGISTER.read_bytes()),
            "formationSha256": HASH(formation_file.read_bytes()), "indexSha256": HASH(index_path.read_bytes()),
            "legacyFormation": roster["formation"], "historySha256": HASH((RESEARCH / "history.json").read_bytes()), "horizons": result,
            "excludedAtFormation": dict(Counter(row["reason"] for row in roster["rows"] if row["reason"]))}


def replay(calibration_file, calibration_sha, modern, prepared, index_file):
    rules = READ(REGISTER)
    assert HASH(calibration_file.read_bytes()) == calibration_sha
    book = READ(calibration_file)
    assert book["registrationSha256"] == HASH(REGISTER.read_bytes())
    receipt = READ(RESEARCH / "fair-value-operating-endpoint-receipt.json")
    assert HASH(modern.read_bytes()) == receipt["scoreSha256"]
    modern_report = READ(modern)
    assert modern_report["forecastSha256"] == receipt["objects"]["forecast.json"]
    directory, cash_file, facts = prepared
    starts = {}
    for day, forecast, sources, _ in V["prepare_formations"](directory, cash_file, facts, READ(V["REGISTRATION"])):
        for row in forecast["rows"]:
            start = sources[row["issuerId"]]
            if row["shareEvidence"] is None or not start["facts"]:
                continue
            current, prior = (start["facts"][k] for k in ("current", "prior"))
            starts[day, row["issuerId"]] = business_inputs(current, prior, current["days"], prior["days"])
    index = V["market_path"](index_file)
    windows = []
    for observation in modern_report["windows"]:
        day, horizon = observation["formation"], observation["horizon"]
        terms = book["horizons"][str(horizon)]["model"]
        included = observation["included"]
        for row in included:
            start = starts[day, row["issuerId"]]
            forecast = row["horizons"][str(horizon)]
            new_eps = row["startEps"] * earnings_ratio(start, terms, horizon, rules["relativeSalesGrowthBounds"])
            price = new_eps * forecast["exitMultiple"]
            row["pricePredictions"][MODEL] = price
            row["epsErrors"][MODEL] = 100 * (new_eps - row["actualEps"]) / row["startEps"]
            row["priceErrors"][MODEL] = 100 * (price - row["actualPrice"]) / row["price"]
        assert all(row["actualExitMultiple"] is not None for row in included)
        earnings = ENDPOINT["summarize"](included, "epsErrors")
        prices = ENDPOINT["summarize"](included, "priceErrors")
        smaller = [row for row in included if row["ticker"] != observation["largestPairedTicker"]]
        controls = READ(V["CALLS"]["REGISTRATION"])
        threshold = 1 - controls["minimumDiscount"]
        primary = (1 + controls["benchmarkRates"][0]) ** horizon / threshold
        _, actual_ratio = index[(day, horizon)]
        major_winners = {r["ticker"] for r in included if r["actualPrice"] > r["price"] * actual_ratio / threshold}
        calls = [r["ticker"] for r in included if r["pricePredictions"][MODEL] >= r["price"] * primary]
        windows.append({"formation": day, "horizon": horizon, "observations": len(included), "earningsErrors": earnings,
                        "priceErrors": prices, "priceWithoutLargest": ENDPOINT["summarize"](smaller, "priceErrors"),
                        "price25PctAheadOfIndex": {"calls": len(calls), "hits": sum(name in major_winners for name in calls),
                                                  "winners": len(major_winners)}, "calledTickers": calls})
    totals = {}
    for h in book["horizons"]:
        samples = [w for w in windows if w["horizon"] == int(h)]
        rollup = {"formations": len(samples), "observations": sum(w["observations"] for w in samples)}
        for key in ("earningsErrors", "priceErrors", "priceWithoutLargest"):
            rollup[key] = {name: {metric: statistics.fmean(w[key][name][metric] for w in samples)
                                  for metric in ("weightedMaePp", "weightedBiasPp")} for name in samples[0][key]}
        rollup["price25PctAheadOfIndex"] = {key: sum(w["price25PctAheadOfIndex"][key] for w in samples)
                                          for key in ("calls", "hits", "winners")}
        totals[h] = rollup
    return {"role": rules["role"], "registrationSha256": book["registrationSha256"], "calibrationSha256": calibration_sha,
            "modernScoreSha256": receipt["scoreSha256"], "totals": totals, "windows": windows}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="mode", required=True)
    f = commands.add_parser("train")
    for name in ("formation", "index", "raw"):
        f.add_argument(name, type=Path)
    r = commands.add_parser("replay")
    r.add_argument("calibration", type=Path)
    r.add_argument("calibration_sha")
    for name in ("modern", "directory", "cash_file", "facts", "market_index"):
        r.add_argument(name, type=Path)
    args = parser.parse_args()
    result = (train(args.formation, args.index, args.raw) if args.mode == "train" else
              replay(args.calibration, args.calibration_sha, args.modern, (args.directory, args.cash_file, args.facts), args.market_index))
    print(json.dumps(result, indent=2))
