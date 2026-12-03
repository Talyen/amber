"""Verify the registered three- and five-year price marks for the March 2020 forecasts."""

import argparse
import json
import math
import runpy
from datetime import datetime
from html import unescape
from pathlib import Path
from re import sub
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research" / "valuation"
REGISTRATION = RESEARCH / "fair-value-march-2020-seven-year-registration.json"
FREEZE = RESEARCH / "fair-value-march-2020-seven-year-freeze.json"
FUND_MARKS = runpy.run_path(str(Path(__file__).with_name("valuation-research-cta-price-screen.py")))["fund_marks"]
CHART = runpy.run_path(str(Path(__file__).with_name("valuation-research-calibrated-september-score.py")))
SUMMARY = runpy.run_path(str(Path(__file__).with_name("valuation-research-september-2021-score.py")))["summarize"]
SPLITS = {
    "AAPL": [("2020-08-31", 4, "AAPL-2020.htm", "four-for-one stock split", "August 31, 2020")],
    "AMZN": [("2022-06-06", 20, "AMZN-2022.htm", "20-for-1", "June 6, 2022")],
    "GOOGL": [("2022-07-18", 20, "GOOGL-2022.htm", "19 additional shares", "July 18, 2022")],
    "NVDA": [("2021-07-20", 4, "NVDA-2021.htm", "four-for-one split", "July 20"),
             ("2024-06-10", 10, "NVDA-2024.htm", "ten-for-one forward stock split", "June 10, 2024")],
    "WMT": [("2024-02-26", 3, "WMT-2024.htm", "3-for-1 forward split", "February 26, 2024")],
}
DISTRIBUTIONS = {
    "PFE": ("PFE-2020.htm", "Viatris", "November 16, 2020"),
    "MRK": ("MRK-2021.htm", "Organon", "June 2, 2021"),
    "T": ("T-2022.htm", "WarnerMedia", "April 8, 2022"),
}
OTHER = {
    "META": ("META-2022.htm", "META", "June 9, 2022"),
    "JNJ": ("JNJ-2023.htm", "Exchange Offer", "August 14, 2023"),
}


def verify_notice(path, *tokens):
    plain = " ".join(unescape(sub(r"<[^>]+>", " ", path.read_text())).split()).casefold()
    assert all(token.casefold() in plain for token in tokens), path.name


def original_share_price(row, folder, start, end, funds, *,
                         splits=SPLITS, distributions=DISTRIBUTIONS, other=OTHER, formation_close_tolerance=0.015):
    ticker = row["ticker"]
    if ticker in distributions:
        file, company, day = distributions[ticker]
        verify_notice(folder / file, company, day, "distribution")
        return None, None, f"Noncash distribution involving {company}."
    if ticker in other:
        file, *tokens = other[ticker]
        verify_notice(folder / file, *tokens)
    split_events = {}
    for session, ratio, file, *tokens in splits.get(ticker, []):
        if start < session <= end:
            verify_notice(folder / file, *tokens)
            split_events[session] = ratio

    file = folder / (ticker + ".json")
    closes, observed_changes = CHART["chart_data"](file)
    chart = json.loads(file.read_text())["chart"]["result"][0]
    zone = ZoneInfo("America/New_York")
    reported = {datetime.fromtimestamp(item["date"], zone).date().isoformat(): item["numerator"] / item["denominator"]
                for item in chart.get("events", {}).get("splits", {}).values()}
    in_window = {day for day in observed_changes if start < day <= end}
    if in_window != set(split_events) or any(reported.get(day) != ratio for day, ratio in split_events.items()):
        return None, None, "Unreconciled change in the daily market record."
    security = row["securityId"]
    primary, secondary = (table.get(security) for table in funds)
    if primary is None or primary != secondary:
        return None, None, "Missing or conflicting terminal marks for the original class."
    if not closes.get(start) or not closes.get(end):
        return None, None, "Missing daily price in a registered session."
    factor = math.prod(split_events.values())
    terminal = float(primary) * factor
    # Both chart prices may already reflect splits that occurred after the
    # terminal date. The ratio cancels that common adjustment.
    implied_formation_close = terminal * closes[start] / closes[end]
    if abs(implied_formation_close - row["formationClose"]) > formation_close_tolerance:
        return None, None, "Daily price ratio conflicts with the confirmed split scale and fund marks."
    return terminal, factor, None


def score_horizon(forecast, folder, horizon, end):
    year = end[:4]
    funds = [FUND_MARKS(folder / f"{name}-{year}.xml", end, filer)
             for name, filer in (("spy", "0000884394"), ("voo", "0000036405"))]
    start = forecast["formation"]
    matched, withheld, changed = [], [], []
    for row in forecast["included"]:
        quote = row["formationClose"]
        weight = row["spyHoldingValue"]
        prices = row["forecasts"][str(horizon)]
        actual, factor, reason = original_share_price(row, folder, start, end, funds)
        if actual is None:
            withheld.append({"ticker": row["ticker"], "weight": weight, "reason": reason,
                             "differencesFromFixed10Pp": {name: 100 * abs(price - prices["fixed10"]) / quote
                                                           for name, price in prices.items()}})
            continue
        errors = {name: 100 * (price - actual) / quote for name, price in prices.items()}
        matched.append({"ticker": row["ticker"], "weight": weight, "formationClose": quote, "actual": actual,
                        "shareFactor": factor, "errors": errors})
        if any(prices[key] != prices["fixed10"] for key in ("revenueOnly", "revenueAndMargins", "pricedGrowth")):
            changed.append({"ticker": row["ticker"], "price": quote, "actual": actual, "forecasts": prices})
    assert len(matched) + len(withheld) == len(forecast["included"])
    sample = SUMMARY(matched)
    total = sample["spyHoldingValue"] + sum(row["weight"] for row in withheld)
    differences = {}
    for key in ("revenueOnly", "revenueAndMargins", "pricedGrowth"):
        delta = (sample["maePp"][key] - sample["maePp"]["fixed10"]) * sample["spyHoldingValue"]
        radius = sum(row["weight"] * row["differencesFromFixed10Pp"][key] for row in withheld)
        differences[key] = {"min": (delta - radius) / total, "max": (delta + radius) / total}
    largest = max(matched, key=lambda row: row["weight"])["ticker"]
    return {"years": horizon, "terminal": end, "matched": sample, "eligibleWeightCovered": sample["spyHoldingValue"] / total,
            "withoutLargest": SUMMARY([row for row in matched if row["ticker"] != largest]),
            "forecastsThatChanged": changed, "withheld": withheld, "candidateMinusFixed10BoundsPp": differences,
            "paired": matched}


def score(forecast_path, folder, archive):
    sha = CHART["sha"]
    formation_receipt = json.loads(FREEZE.read_text())
    registration = json.loads(REGISTRATION.read_text())
    assert sha(REGISTRATION) == formation_receipt["registrationSha256"]
    assert sha(forecast_path) == formation_receipt["objects"]["forecast.json"]
    forecast = json.loads(forecast_path.read_text())
    assert forecast["formation"] == registration["formation"]
    assert forecast["terminal"] == registration["terminal"]
    by_file = json.loads((folder / "source-urls.json").read_text())
    sources = {file: {"url": url, "sha256": sha(folder / file)} for file, url in by_file.items()}
    windows = [score_horizon(forecast, folder, h, registration["interimPriceSessions"][str(h)]) for h in (3, 5)]
    return {"role": "march-2020-interim-development-price-score", "formation": forecast["formation"],
            "forecastSha256": formation_receipt["objects"]["forecast.json"],
            "weights": forecast["weights"], "windows": windows, "sources": sources, "outcomeArchiveSha256": archive,
            "limitation": "The two comparisons use frozen forecasts but share the same historical formation and overlap other tests. They use nominal prices with independently checked share units and exclude ordinary dividends. The seven-year endpoint was not used."}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("forecasts", type=Path)
    cli.add_argument("outcomes", type=Path)
    cli.add_argument("archive_sha")
    args = cli.parse_args()
    print(json.dumps(score(args.forecasts, args.outcomes, args.archive_sha), indent=2))
