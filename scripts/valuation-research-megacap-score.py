"""Append the two frozen mega-cap cases to the matched September 2023 score."""

import argparse
import json
import runpy
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research" / "valuation"
PRICE = runpy.run_path(str(Path(__file__).with_name("valuation-research-calibrated-september-score.py")))


def run(forecast_file, directory):
    freeze = json.loads((RESEARCH / "fair-value-megacap-formation-freeze.json").read_text())
    sha = PRICE["sha"]
    assert sha(forecast_file) == freeze["objects"]["megacap-forecasts.json"]
    base_path = RESEARCH / "fair-value-calibrated-september-score.json"
    base = json.loads(base_path.read_text())
    forecasts = json.loads(forecast_file.read_text())
    assert forecasts["registrySha256"] == freeze["registeredSources"]
    assert forecasts["formation"] == base["formation"]
    marks = []
    sources = {}
    for path, (filer, series, url) in PRICE["SOURCES"].items():
        digest = sha(directory / path)
        assert digest == base["sources"][path]["sha256"]
        marks.append(PRICE["fund_marks"](directory / path, filer, series, base["terminal"]))
        sources[path] = {"sha256": digest, "url": url}

    notice = directory / "nvda-split.htm"
    raw = notice.read_text()
    assert "ten-for-one forward stock split" in raw and "June 10, 2024" in raw
    sources[notice.name] = {"sha256": sha(notice), "url": "https://www.sec.gov/Archives/edgar/data/1045810/000104581024000144/nvda-20240607.htm"}
    extra = []
    for row in forecasts["cases"]:
        ticker = row["ticker"]
        file = directory / f"{ticker}.json"
        chart = json.loads(file.read_text())["chart"]["result"][0]
        closes, actions = PRICE["chart_data"](file)
        actions = [day for day in actions if base["formation"] < day <= base["terminal"]]
        if ticker == "NVDA":
            entries = chart["events"]["splits"].values()
            zone = ZoneInfo("America/New_York")
            event, = [entry for entry in entries if datetime.fromtimestamp(entry["date"], zone).date().isoformat() == "2024-06-10"]
            assert actions == ["2024-06-10"] and event["numerator"] == 10 and event["denominator"] == 1
            factor = 10
        else:
            assert ticker == "GOOGL" and not actions
            factor = 1
        isin = row["securityId"].removeprefix("ISIN:")
        first, second = [fund[isin] for fund in marks]
        assert abs(first - second) <= 0.01 and abs(first - closes[base["terminal"]]) <= 0.01
        assert abs(row["formationClose"] - factor * closes[base["formation"]]) <= 0.01
        actual = round(first, 2) * factor
        price = row["formationClose"]
        predictions = {"intrinsic": row["intrinsic"]["3"], "marketAnchored": row["anchor"]["3"],
                       "fixed8": price * 1.08 ** 3, "fixed10": price * 1.10 ** 3, "calibrated": row["calibrated"]["3"]}
        extra.append({"ticker": ticker, "marketCap": row["marketCap"], "formationClose": price, "splitFactor": factor,
                      "observedPriceOnFormationShareBasis": actual, "predictions": predictions,
                      "absoluteErrorPp": {method: 100 * abs(predicted - actual) / price for method, predicted in predictions.items()}})
        sources[file.name] = {"sha256": sha(file), "url": PRICE["CHART"].format(ticker=ticker)}

    sample = base["primary"]
    new_cap = sum(row["marketCap"] for row in extra)
    cap = sample["marketCap"] + new_cap
    combined_error = {method: (error * sample["marketCap"] +
        sum(row["marketCap"] * row["absoluteErrorPp"][method] for row in extra)) / cap
        for method, error in sample["maePp"].items()}
    return {"role": "later-period-price-comparison-with-megacaps", "formation": base["formation"], "terminal": base["terminal"],
            "previousScoreSha256": sha(base_path), "forecastSha256": sha(forecast_file),
            "paired": sample["issuers"] + len(extra), "marketCap": cap, "additionalIssuerCapShare": new_cap / cap,
            "combinedMaePp": combined_error, "additionalCases": extra, "withheld": base["withheld"],
            "sources": sources, "archive": json.loads((directory / "archive.json").read_text()),
            "limitation": "Retrospective later three-year price comparison. Price proxies are on the original share basis and exclude cash dividends. The two new issuers were frozen before their terminal marks were inspected. Five- and seven-year outcomes for this formation have yet to mature."}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("forecasts", type=Path)
    parser.add_argument("outcome_sources", type=Path)
    args = parser.parse_args()
    print(json.dumps(run(args.forecasts, args.outcome_sources), indent=2))
