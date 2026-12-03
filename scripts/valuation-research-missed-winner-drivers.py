"""Attribute missed five-year stock winners to earnings and exit valuation."""

import argparse
from collections import Counter
import json
import math
from pathlib import Path
import runpy

HERE = Path(__file__).resolve().parent
TRIAGE = runpy.run_path(str(HERE / "valuation-research-shortlist-stress-triage.py"))
READ, HASH, RESEARCH, PINNED = (TRIAGE[key] for key in ("READ", "HASH", "RESEARCH", "pinned"))
REGISTER = RESEARCH / "fair-value-missed-winner-drivers-registration.json"
GROWTH = "growthAtReasonablePrice"
BLEND = "equalBlendCappedAt40Pct"
MODELS = (BLEND, GROWTH)
VARIANTS = ("original", "filedEarnings", "realizedMultiple", "both")


def matched_row(price, filed):
    if filed is None:
        return None
    assert filed["issuerId"] == price["id"]
    assert math.isclose(filed["weight"], price["weight"], rel_tol=1e-8)
    original = filed["initialPrice"]
    actual = filed["terminalPrice"]
    growth = filed["forecastOperatingEps"][GROWTH]
    growth_price = filed["forecastMultiple"] * growth
    assert math.isclose(actual / original, price["actual"], rel_tol=1e-8)
    assert math.isclose(growth_price / original, price["forecasts"][GROWTH], rel_tol=1e-8)
    assert original > 0 and growth > 0 and filed["actualOperatingEps"] > 0
    return filed


def trial(price, filed, cutoff, model):
    forecast_price_ratio = price["forecasts"][model]
    if filed is None:
        return {"original": forecast_price_ratio >= cutoff}
    growth = filed["forecastOperatingEps"][GROWTH]
    realized_earnings_ratio = filed["actualOperatingEps"] / growth
    realized_multiple_price_ratio = growth * filed["actualMultiple"] / filed["initialPrice"]
    values = {"original": forecast_price_ratio, "filedEarnings": forecast_price_ratio * realized_earnings_ratio,
              "realizedMultiple": realized_multiple_price_ratio, "both": price["actual"]}
    assert math.isclose(realized_multiple_price_ratio * realized_earnings_ratio, values["both"], rel_tol=1e-10)
    return {key: value >= cutoff for key, value in values.items()}


def summarize(windows, floor, cutoff, discount, *, omit_largest=False):
    joined, dates = [], {}
    for formation, price_window, earnings in windows:
        prices = [row for row in price_window["rows"] if row["weight"] >= floor and row["actual"] is not None]
        if omit_largest and prices:
            largest = min(prices, key=lambda row: (-row["weight"], row["id"]))
            prices = [row for row in prices if row is not largest]
        total = sum(row["weight"] for row in prices)
        winner_hurdle = price_window["indexRatio"] / (1 - discount)
        rows = []
        for price in prices:
            filed = matched_row(price, earnings.get(price["id"]))
            winner = price["actual"] > winner_hurdle
            gain = price["weight"] / total * max(0.0, price["actual"] - winner_hurdle)
            rows.append({"formation": formation, "id": price["id"], "ticker": filed["ticker"] if filed else None,
                         "winner": winner, "matched": filed is not None, "gain": gain,
                         "calls": {model: trial(price, filed, cutoff, model) for model in MODELS}})
        joined.extend(rows)
        dates[formation] = {"verifiedPrices": len(rows), "filedEarningsMatched": sum(row["matched"] for row in rows),
                            "verifiedWinners": sum(row["winner"] for row in rows)}

    models = {}
    for model in MODELS:
        complete = [row for row in joined if row["matched"]]
        missed = [row for row in joined if row["winner"] and not row["calls"][model]["original"]]
        missing = [row for row in missed if not row["matched"]]
        supported = [row for row in missed if row["matched"]]
        gains = sum(row["gain"] for row in supported)
        cases, counts = [], Counter()
        for row in supported:
            calls = row["calls"][model]
            if calls["filedEarnings"] and calls["realizedMultiple"]:
                driver = "either"
            elif calls["filedEarnings"]:
                driver = "filed earnings only"
            elif calls["realizedMultiple"]:
                driver = "realized multiple only"
            else:
                driver = "both required" if calls["both"] else "below absolute entry threshold even with both"
            counts[driver] += 1
            cases.append({key: row[key] for key in ("formation", "id", "ticker", "gain")} | {"driver": driver})
        models[model] = {"verifiedMissedWinners": len(missed), "missedWithFiledEarnings": len(supported),
                         "missedWithoutFiledEarnings": len(missing), "drivers": dict(counts),
                         "fractionOfMatchedMissedGainsRecovered": {
                             variant: sum(row["gain"] for row in supported if row["calls"][model][variant]) / gains if gains else None
                             for variant in VARIANTS if variant != "original"},
                         "completeMatchedCalls": {
                             variant: {"winners": sum(row["winner"] and row["calls"][model][variant] for row in complete),
                                       "nonwinners": sum(not row["winner"] and row["calls"][model][variant] for row in complete)}
                             for variant in VARIANTS},
                         "missedCases": cases}
    return {"dates": dates, "models": models}


def run(earnings_path, pack_path):
    rules = READ(REGISTER)
    sources = {name: PINNED(RESEARCH / name, digest) for name, digest in rules["inputs"].items()}
    earnings_digest = sources["fair-value-broad-earnings-errors-receipt.json"]["objects"]["earnings-score.json"]
    pack_digest = sources["fair-value-company-sweep-receipt.json"]["objects"]["panels.json"]
    earnings = PINNED(earnings_path, earnings_digest)
    pack = PINNED(pack_path, pack_digest)
    hurdle = sources["fair-value-undervaluation-registration.json"]
    discount = hurdle["minimumDiscount"]
    cutoff = (1 + hurdle["benchmarkRates"][0]) ** 5 / (1 - discount)
    filed = {window["formation"]: window for window in earnings["windows"]}
    scopes = {}
    for panel, floor in zip(("modernFiveYear", "modernFiveYearAbove50B"), rules["capitalizationCutsUsd"], strict=True):
        group = pack["panels"][panel]
        assert group["horizon"] == earnings["horizon"] == 5
        windows = []
        for window in group["formations"]:
            if window["formation"] in filed:
                financials = filed[window["formation"]]
                assert financials["terminal"] == window["terminal"]
                by_issuer = {row["issuerId"]: row for row in financials["rows"]}
                assert len(by_issuer) == len(financials["rows"])
                windows.append((window["formation"], window, by_issuer))
        assert len(windows) == len(filed)
        scopes[str(floor)] = summarize(windows, floor, cutoff, discount) | {
            "withoutLargest": summarize(windows, floor, cutoff, discount, omit_largest=True)}
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "earningsScoreSha256": earnings_digest,
            "developmentPackSha256": pack_digest, "comparisons": scopes}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("earnings_score", type=Path)
    parser.add_argument("forecast_pack", type=Path)
    args = parser.parse_args()
    print(json.dumps(run(args.earnings_score, args.forecast_pack), indent=2, sort_keys=True, allow_nan=False))
