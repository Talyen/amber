"""Score a frozen semiconductor formation against split-adjusted terminal share values."""
import json
import sys
from hashlib import sha256
from pathlib import Path
from statistics import mean, median

root = Path("research/valuation")
formation = root / "semiconductor-rebound-formation.json"
marks = json.loads((root / "semiconductor-rebound-outcomes.json").read_text())
assert marks["formationSha256"] == sha256(formation.read_bytes()).hexdigest()
book = json.loads(formation.read_text())
models = ("baseline", "candidate", "benchmark")
prices = {(r["ticker"], r["date"]): r["close"] for r in marks["quotes"]}
assert len(prices) == len(marks["quotes"])
assert all(value > 0 for value in prices.values())


def original_share_value(ticker, start, end):
    units = 1.0
    for event in marks["corporateActions"]:
        if ticker == event["ticker"] and start < event["date"] <= end:
            units *= event["ratio"]
            ticker = event["successor"]
    return prices.get((ticker, end), 0) * units or None


def errors(rows, measure):
    return {model: measure([r["errors"][model] for r in rows]) for model in models}


scores = []
for window in book["windows"]:
    for i, horizon in enumerate(book["years"]):
        end = marks["sessions"][window["date"]][str(horizon)]
        if end is None:
            continue
        observed, unresolved = [], []
        for company in window["companies"]:
            actual = original_share_value(company["ticker"], window["date"], end)
            if actual is None:
                unresolved.append(company["ticker"])
                continue
            observed.append(dict(ticker=company["ticker"], originalShareValue=actual,
                errors={m: 100 * abs(company[m][i] - actual) / company["price"] for m in models}))
        by_gain = sorted(observed, key=lambda r: r["errors"]["baseline"] - r["errors"]["candidate"], reverse=True)
        scores.append(dict(date=window["date"], role=window["role"], horizon=horizon, end=end, matched=len(observed),
            improved=sum(r["errors"]["candidate"] < r["errors"]["baseline"] - 1e-9 for r in observed),
            worsened=sum(r["errors"]["candidate"] > r["errors"]["baseline"] + 1e-9 for r in observed),
            mae=errors(observed, mean), median=errors(observed, median), largestImprovement=by_gain[0]["ticker"],
            maeWithoutLargestImprovement=errors(by_gain[1:], mean), companies=observed, unresolved=unresolved))
summary = {}
for years in book["years"]:
    for role in ("development", "reserved"):
        windows = [s for s in scores if s["horizon"] == years and s["role"] == role]
        if windows:
            summary[f"{role}-{years}"] = {model: mean(s["mae"][model] for s in windows) for model in models}
with Path(sys.argv[1]).open("x") as f:
    json.dump(dict(summary=summary, windows=scores), f, allow_nan=False, indent=2)
    f.write("\n")
