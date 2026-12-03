"""Score frozen five-year forecasts after checking both share-class marks and action paths."""

import argparse
import json
import math
import runpy
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research" / "valuation"
READER = runpy.run_path(str(ROOT / "scripts/valuation-research-calibrated-september-score.py"))
SEC = "https://www.sec.gov/Archives/edgar/data/"
ACTION = {
    "AMZN": ("1018724/000101872422000009/amzn-20220309.htm", "June 6, 2022", "20-for-1"),
    "GOOGL": ("1652044/000119312522167375/d294315d8k.htm", "July", "19 additional shares"),
    "TSLA": ("1318605/000156459022028207/tsla-ex991_6.htm", "August 25, 2022", "three-for-one split"),
    "NVDA": ("1045810/000104581024000144/nvda-20240607.htm", "June 10, 2024", "ten-for-one forward stock split"),
    "NFLX": ("1065280/000106528025000407/nflx-20251030.htm", "November 17, 2025", "ten-for-one forward stock split"),
    "CMCSA": ("1166691/000095010326000079/dp239108_8k.htm", "January 2, 2026", "one share of Versant"),
    "META": ("1326801/000132680122000070/may312022-exhibit991.htm", "June 9, 2022", "META"),
    "JNJ": ("200406/000162828023030300/jjscto-ia4.htm", "August 14, 2023", "offer by Johnson"),
}
SPLITS = {"AMZN": ("2022-06-06", 20), "GOOGL": ("2022-07-18", 20), "TSLA": ("2022-08-25", 3),
          "NVDA": ("2024-06-10", 10), "NFLX": ("2025-11-17", 10)}
CHART = "https://query1.finance.yahoo.com/v8/finance/chart/{ticker}?period1=1632873600&period2=1790985600&interval=1d&events=div%2Csplits"


def source_notice(directory, ticker):
    src, *tokens = ACTION[ticker]
    path = directory / (ticker + ".htm")
    raw = path.read_text()
    assert all(token.casefold() in raw.casefold() for token in tokens), ticker
    return {"url": SEC + src, "sha256": READER["sha"](path)}


def nominal_terminal(row, funds, directory, start, end):
    ticker = row["ticker"]
    file = directory / (ticker + ".json")
    chart = json.loads(file.read_text())["chart"]["result"][0]
    closes, changes = READER["chart_data"](file)
    events = [day for day in changes if start < day <= end]
    split = SPLITS.get(ticker)
    factor = 1
    if ticker == "CMCSA":
        return None, "Noncash distribution of Versant."
    if split:
        session, factor = split
        zone = ZoneInfo("America/New_York")
        reported = [(datetime.fromtimestamp(event["date"], zone).date().isoformat(),
                     event["numerator"] / event["denominator"])
                    for event in chart.get("events", {}).get("splits", {}).values()]
        if events != [session] or (session, factor) not in reported:
            return None, "The market series does not confirm the issuer's split."
    elif events:
        return None, "Unreconciled in-window action."
    isin = row["securityId"].removeprefix("ISIN:")
    prices = [fund.get(isin) for fund in funds]
    if None in prices or abs(prices[0] - prices[1]) > 0.01:
        return None, "Inconsistent or missing terminal share class in the two fund filings."
    if closes.get(start) is None or closes.get(end) is None:
        return None, "Missing daily price at a frozen endpoint."
    if abs(prices[0] - closes[end]) > 0.01 or abs(row["formationClose"] - factor * closes[start]) > 0.01:
        return None, "Daily series and original fund prices disagree on the original share basis."
    return round(prices[0], 2) * factor, None


def summarize(rows):
    weight = sum(row["weight"] for row in rows)
    def metric(error):
        return {key: sum(row["weight"] * error(row["errors"][key]) for row in rows) / weight for key in rows[0]["errors"]}

    return {"issuers": len(rows), "spyHoldingValue": weight, "maePp": metric(abs),
            "signedErrorPp": metric(lambda value: value),
            "rmsePp": {key: math.sqrt(value) for key, value in metric(lambda value: value * value).items()}}


def score(forecast_path, source, archive_sha):
    forecast = json.loads(forecast_path.read_text())
    sha = READER["sha"]
    receipt = json.loads((RESEARCH / "fair-value-september-2021-five-year-freeze.json").read_text())
    assert sha(forecast_path) == receipt["forecastSha256"]
    start, end = forecast["formation"], forecast["terminal"]
    old = json.loads((RESEARCH / "fair-value-calibrated-september-score.json").read_text())
    assert old["terminal"] == end
    funds, sources = [], {}
    for name, (filer, series, url) in READER["SOURCES"].items():
        path = source / name
        digest = sha(path)
        assert digest == old["sources"][name]["sha256"]
        funds.append(READER["fund_marks"](path, filer, series, end))
        sources[name] = {"url": url, "sha256": digest}

    paired, withheld, changed = [], [], []
    for row in forecast["included"]:
        name = row["ticker"]
        path = source / (name + ".json")
        sources[path.name] = {"url": CHART.format(ticker=name), "sha256": sha(path)}
        if name in ACTION:
            sources[name + ".htm"] = source_notice(source, name)
        measured, reason = nominal_terminal(row, funds, source, start, end)
        weight = row["spyHoldingValue"]
        price = row["formationClose"]
        estimates = row["forecasts"]["5"]
        if measured is None:
            withheld.append({"ticker": name, "weight": weight, "reason": reason,
                             "differencesFromFixed10Pp": {key: 100 * abs(estimate - estimates["fixed10"]) / price
                                                          for key, estimate in estimates.items()}})
            continue
        errors = {key: 100 * (estimate - measured) / price for key, estimate in estimates.items()}
        paired.append({"ticker": name, "weight": weight, "actual": measured, "errors": errors})
        if any(estimates[key] != estimates["fixed10"] for key in ("revenueOnly", "revenueAndMargins")):
            changed.append({"ticker": name, "price": price, "actual": measured, "forecasts": estimates,
                            "absoluteErrorsPp": {key: abs(value) for key, value in errors.items()}})
    assert len(paired) + len(withheld) == len(forecast["included"])
    sample = summarize(paired)
    total = sample["spyHoldingValue"] + sum(row["weight"] for row in withheld)
    bounds = {}
    for key in ("revenueOnly", "revenueAndMargins"):
        delta = (sample["maePp"][key] - sample["maePp"]["fixed10"]) * sample["spyHoldingValue"]
        radius = sum(row["weight"] * row["differencesFromFixed10Pp"][key] for row in withheld)
        bounds[key] = {"min": (delta - radius) / total, "max": (delta + radius) / total}
    largest = max(paired, key=lambda row: row["weight"])["ticker"]
    return {"role": "additional-five-year-earnings-expansion-score", "formation": start, "terminal": end,
            "forecastSha256": receipt["forecastSha256"], "weights": forecast["weights"], "matched": sample,
            "eligibleWeightCovered": sample["spyHoldingValue"] / total,
            "exLargest": summarize([row for row in paired if row["ticker"] != largest]),
            "withoutNvidiaAndAlphabet": summarize([row for row in paired if row["ticker"] not in ("NVDA", "GOOGL")]),
            "changedCases": changed, "withheld": withheld, "candidateMinusFixed10BoundsPp": bounds,
            "outcomeArchiveSha256": archive_sha, "sources": sources,
            "limitation": "Additional historical five-year formation with reused terminal period. Realized nominal share prices are proxies for fair value. The action check combines daily market records and available issuer filings, and does not count ordinary dividends."}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("forecasts", type=Path)
    cli.add_argument("outcome_sources", type=Path)
    cli.add_argument("archive_sha")
    args = cli.parse_args()
    print(json.dumps(score(args.forecasts, args.outcome_sources, args.archive_sha), indent=2))
