"""Five-year SaaS error attribution and a dated continuation-value experiment."""
import json
import sys
import runpy
from pathlib import Path
from statistics import mean, median

CYCLE = runpy.run_path(str(Path(__file__).with_name("valuation-cloud-cycle.py")))
MODEL = CYCLE["MODEL"]
ROOT = CYCLE["ROOT"]


def read(name):
    return json.loads((ROOT / (name + ".json")).read_text())


def write(name, value):
    (ROOT / (name + ".json")).write_text(json.dumps(value, indent=2, allow_nan=False) + "\n")


def diagnostic_value(company, forecast, actual, fields):
    sales = actual["revenue"] if "revenue" in fields else forecast["revenue"]
    fcf = actual["fcf"] if "fcf" in fields else forecast["cashFlow5"]
    cash = forecast["cash4"] + fcf
    issue_price = company["price"] * 1.10**4 * .75
    funding_shares = max(0, -cash) / issue_price
    shares = actual["dilutedShares"] if "shares" in fields else forecast["shares4"] + funding_shares
    net_cash = max(0, cash) - company["debt"]
    # Each post-year-five cash flow in the frozen DCF is linear in year-five revenue.
    continuation = forecast["continuation5"] * sales / forecast["revenue"]
    return max(0, continuation + net_cash) / shares


def statistics(rows, variants):
    results = {}
    for name in variants:
        errors = [100 * abs(row[name] - row["actualPrice"]) / row["entry"] for row in rows]
        original = [100 * abs(row["baseline"] - row["actualPrice"]) / row["entry"] for row in rows]
        deltas = [a - b for a, b in zip(original, errors)]
        results[name] = dict(count=len(rows), mae=mean(errors), median=median(errors),
                             improved=sum(x > 1e-7 for x in deltas), meanImprovement=mean(deltas))
    return results


def attribute():
    forms = CYCLE["load"]("formation")
    outcomes = CYCLE["load"]("outcomes")
    extras = read("cloud-continuation-actuals")
    scores = CYCLE["load"]("score")
    result = {}
    for year, panel in forms.items():
        peer = median(panel["peerGrossMargins"].values())
        actuals = {r["cik"]: r for r in outcomes[year]}
        prior = {r["ticker"]: r for r in scores[year]["rows"]}
        rows = []
        skipped = []
        for company in panel["companies"]:
            end = actuals[company["cik"]]
            t = company["ticker"]
            if "revenue" not in end:
                skipped.append(dict(ticker=t, outcome=end["kind"], actualPrice=end["price"]))
                continue
            exp = extras[year][t]
            assert exp["accession"] == end["accession"]
            cash = exp["cfo"] - exp["sbc"] - sum(amount for _, amount in exp["capitalSpending"])
            actual = dict(revenue=end["revenue"], fcf=cash, dilutedShares=exp["dilutedShares"])
            forecast = MODEL["project"](company, 1, trace=True, **CYCLE["inputs"](company, peer, 1))
            row = dict(ticker=t, entry=company["price"], actualPrice=end["price"], forecast=forecast, observed=actual)
            for label, fields in (("baseline", ()), ("revenue", ("revenue",)), ("fcf", ("fcf",)),
                                  ("shares", ("shares",)), ("joint", ("revenue", "fcf", "shares"))):
                row[label] = diagnostic_value(company, forecast, actual, fields)
            assert abs(row["baseline"] - prior[t]["variants"]["combined"]["price"]) < 1e-7
            rows.append(row)
        result[year] = dict(summary=statistics(rows, ("baseline", "revenue", "fcf", "shares", "joint")),
                            rows=rows, missingStandaloneReports=skipped)
    return result



def formation_forecasts():
    packet = read("cloud-continuation-formation")
    companies = packet["companies"]
    assert all(c["filed"] <= packet["formation"] and c["price"] > 0 for c in companies)
    eligible = [c for c in companies if c["shares"] * c["price"] >= 1000]
    peers = [c for c in eligible if min(c["ebit"], c["net"]) > 0]
    stable = .025
    kept_growth = {}
    for c in companies:
        prior_growth = c["priorSales"] / c["earlierSales"] - 1
        if prior_growth >= .10:
            kept_growth[c["ticker"]] = (c["growth"] - stable) / (prior_growth - stable)
    persistence = MODEL["clamp"](median(kept_growth.values()), .50, .95)
    conversion = {}
    for c in peers:
        assert c["gross"] and c["capexRows"] and c["cfo"] is not None and c["sbc"] is not None
        cash = c["cfo"] - sum(v for _, v in c["capexRows"]) - c["sbc"] + .05 * .75 * c["debt"]
        conversion[c["ticker"]] = cash / c["gross"]
    mature_conversion = MODEL["clamp"](median(conversion.values()), 0., 1.)
    gross_fallback = median(c["gross"] / c["sales"] for c in peers)
    peer_margin = median(c["ebit"] / c["sales"] for c in peers)
    multiples = [(c["shares"] * c["price"] - c["cash"] + c["debt"]) / c["sales"] for c in peers]
    peer_stats = dict(margin=[peer_margin] * 3, multiple=median(multiples))
    known = {c["cik"] for v in CYCLE["load"]("formation").values() for c in v["companies"]}
    rows = []
    for c in eligible:
        if min(c["ebit"], c["net"]) > 0:
            continue
        base = MODEL["project"](dict(c, peers=peer_stats), 1, trace=True)
        g = MODEL["clamp"](c["growth"], -.30, .80)
        g += (stable - g) * 4 / 9
        sales = base["revenue"]
        initial_margin = base["margin"] - .25 * max(0., base["margin"]) - max(0., g / (1 + g)) / 2
        gross_margin = c["gross"] / c["sales"] if c["gross"] is not None else gross_fallback
        mature_margin = mature_conversion * gross_margin
        continuation = 0.
        for year in range(6, 16):
            g = stable + persistence * (g - stable) if year < 15 else stable
            sales *= 1 + g
            margin = initial_margin + (mature_margin - initial_margin) * min(1, (year - 5) / 5)
            continuation += sales * margin / 1.11**(year - 5)
        continuation += sales * (1 + stable) * mature_margin / (.11 - stable) / 1.11**10
        revised = max(0., continuation + base["netCash5"]) / base["shares"]
        rows.append(dict(ticker=c["ticker"], cik=c["cik"], entry=c["price"], seenIssuer=c["cik"] in known,
                         baseline=base["value"], revised=revised, flat=c["price"], tenPercent=c["price"] * 1.10**5,
                         peer=base["peer"], matureMargin=mature_margin, projectedSales5=base["revenue"]))
    return dict(formation=packet["formation"], testEnd="2022-06-30", persistence=persistence,
                conversion=mature_conversion, growthObservations=kept_growth, peerCashConversions=conversion,
                projected=rows)


def holdout_score(frozen):
    outcomes = read("cloud-continuation-outcomes")
    assert {r["ticker"] for r in frozen["projected"]} == set(outcomes)
    rows = []
    for row in frozen["projected"]:
        end = outcomes[row["ticker"]]
        if end["price"] is not None:
            rows.append(dict(row, actualPrice=end["price"] * end["commonSharesPerEntryShare"], outcome=end["kind"]))
    samples = {"all": rows, "previouslyUntestedIssuers": [r for r in rows if not r["seenIssuer"]],
               "cashAcquisitions": [r for r in rows if r["outcome"] == "cash acquisition"]}
    metrics = {k: statistics(v, ("baseline", "revised", "flat", "tenPercent", "peer"))
               for k, v in samples.items() if v}
    return dict(metrics=metrics, rows=rows, unresolved=len(outcomes) - len(rows))


if __name__ == "__main__":
    if sys.argv[1:] == ["freeze"]:
        write("cloud-continuation-forecast", formation_forecasts())
    elif sys.argv[1:] == ["score"]:
        frozen = read("cloud-continuation-forecast")
        assert frozen == formation_forecasts(), "Forecast packet differs from formation-only replay"
        write("cloud-continuation-score", holdout_score(frozen))
    elif not sys.argv[1:]:
        write("cloud-continuation-diagnostics", attribute())
    else:
        raise SystemExit("Expected freeze, score, or no argument for attribution")
