"""Score both frozen experiments against original-share price outcomes."""
import json
import runpy
from collections import defaultdict
from pathlib import Path
from statistics import mean, median

ROOT = Path(__file__).resolve().parents[1] / "research/valuation"


def read(stem):
    return json.loads((ROOT / (stem + ".json")).read_text())


def large_companies():
    evidence = read("large-company-outcomes")
    rows = []
    for window in read("large-company-frozen")["windows"]:
        start = window["date"]
        for i, end in enumerate(evidence["sessions"][start]):
            for c in window["companies"]:
                ticker = c["ticker"]
                holdings = {ticker: 1}
                for a in evidence["actions"]:
                    parent, security = a["parent"], a["security"]
                    if start < a["date"] <= end and parent in holdings:
                        if parent == security:
                            holdings[parent] *= a["ratio"]
                        else:
                            holdings[security] = holdings.get(security, 0) + holdings[parent] * a["ratio"]
                actual = sum(units * evidence["closes"][end][name] for name, units in holdings.items())
                rows.append(dict(ticker=ticker, entryDate=start, exitDate=end, years=(3,5,7)[i], entry=c["price"],
                                 holdings=holdings, actual=actual, model=c["baseline"][i], benchmark=c["benchmark"][i]))
    summary = {}
    for horizon in (3, 5, 7):
        issuers = defaultdict(list)
        for row in rows:
            if row["years"] == horizon:
                issuers[row["ticker"]].append(row)
        averages = {t: {k: mean(error(r, k) for r in observations) for k in ("model", "benchmark")}
                    for t, observations in issuers.items()}
        summary[horizon] = dict(observations=sum(map(len, issuers.values())), issuers=len(issuers),
                                modelWins=sum(a["model"] < a["benchmark"] for a in averages.values()),
                                mean={k: mean(a[k] for a in averages.values()) for k in ("model", "benchmark")},
                                median={k: median(a[k] for a in averages.values()) for k in ("model", "benchmark")},
                                byIssuer=averages)
    return dict(summary=summary, observations=rows)


def error(row, key):
    return 100 * abs(row[key] - row["actual"]) / row["entry"]


def software():
    frozen, outcomes = read("sales-efficiency-frozen"), read("sales-efficiency-outcomes")
    replay = runpy.run_path(str(Path(__file__).with_name("valuation-sales-efficiency.py")))["freeze"]
    assert replay(read("sales-efficiency-inputs")) == frozen
    cash = {t: v[1] for t, v in outcomes["cashAcquisitions"].items()}
    closes = {r["act_symbol"]: float(r["close"]) for r in outcomes["observedCloses"]}
    assert not cash.keys() & closes.keys()
    actual = {**cash, **closes}
    assert set(actual) == {f["ticker"] for f in frozen["forecasts"]}
    rows = [dict(f, actual=actual[f["ticker"]], acquired=f["ticker"] in cash) for f in frozen["forecasts"]]
    best = max(rows, key=lambda r: error(r, "control") - error(r, "efficiency"))
    def metrics(sample):
        return {k: dict(mean=mean(error(r,k) for r in sample), median=median(error(r,k) for r in sample),
                        challengerWins=sum(error(r,"efficiency") < error(r,k) for r in sample),
                        ties=sum(error(r,"efficiency") == error(r,k) for r in sample))
                for k in ("efficiency","control","peer","tenPercent")}
    return dict(all=metrics(rows), largestGain=best["ticker"],
                exceptLargestGain=metrics([r for r in rows if r is not best]),
                stillListed=metrics([r for r in rows if not r["acquired"]]), observations=rows)


if __name__ == "__main__":
    print(json.dumps(dict(large=large_companies(), software=software()), indent=2))
