"""Replay the pre-specified five-year SaaS comparison from two portable SEC panels."""

import json
import runpy
from pathlib import Path
from statistics import mean, median

MODEL = runpy.run_path(str(Path(__file__).with_name("valuation-loss-making.py")))
ROOT = Path(__file__).resolve().parent.parent / "research" / "valuation"
VARIANTS = {
    "original": (),
    "retention": ("retention_shift",),
    "grossProfit": ("margin_shift",),
    "funding": ("cash_shift",),
    "combined": ("retention_shift", "margin_shift", "cash_shift"),
}


def load(name):
    return json.loads((ROOT / f"cloud-cycle-{name}.json").read_text())


def inputs(company, peer_gross_margin, scenario):
    d = company["drivers"]
    bounded = MODEL["clamp"]
    shifts = {}
    if d["netRetentionPct"] is not None:
        shifts["retention_shift"] = bounded(
            (d["netRetentionPct"] / 100 - 1.10) / 2, -0.10, 0.10
        )
    if company["growth"] >= 0.05 and None not in (
        d["gross"],
        d["priorGross"],
        d["priorSales"],
    ):
        incremental_margin = (d["gross"] - d["priorGross"]) / (
            company["sales"] - d["priorSales"]
        )
        shifts["margin_shift"] = 0.35 * bounded(
            incremental_margin - peer_gross_margin, -0.30, 0.30
        )
    if None not in (d["cfo"], d["sbc"], d["capex"], d["priorSales"]):
        cash_generated = (
            d["cfo"] - d["sbc"] - d["capex"] - d["separateCapitalizedSpend"]
        )
        pretax = company["ebit"] - 0.05 * company["debt"]
        reinvestment = (
            max(0, company["sales"] - d["priorSales"]) / (1.25, 2, 3)[scenario]
        )
        modeled_cash = pretax - 0.25 * max(0, pretax) - reinvestment
        shifts["cash_shift"] = bounded(
            (cash_generated - modeled_cash) / company["sales"], -0.25, 0.25
        )
    return shifts


def one_company(company, actual, peers):
    price = company["price"]
    if company["date"] != actual["date"] or actual["price"] < 0:
        raise ValueError("Mismatched or invalid endpoint")
    row = dict(
        ticker=company["ticker"],
        entry=price,
        actual=actual["price"],
        outcome=actual["kind"],
    )
    variants = {}
    for variant, features in VARIANTS.items():
        scenarios = []
        for i in range(3):
            shifts = inputs(company, peers, i)
            scenarios.append(
                MODEL["project"](
                    company, i, **{f: shifts[f] for f in features if f in shifts}
                )
            )
        central = scenarios[1]
        prices = [s["value"] for s in scenarios]
        result = dict(price=central["value"], low=min(prices), high=max(prices))
        if "revenue" in actual:
            result["revenueGrowthErrorPP"] = 100 * abs(
                (central["revenue"] / company["sales"]) ** 0.2
                - (actual["revenue"] / company["sales"]) ** (1 / actual["years"])
            )
        if "margin" in actual:
            result["operatingMarginErrorPP"] = 100 * abs(
                central["margin"] - actual["margin"]
            )
        if "shares" in actual:
            result["shareGrowthErrorPP"] = 100 * abs(
                (central["shares"] / company["shares"]) ** 0.2
                - (actual["shares"] / company["shares"]) ** (1 / actual["years"])
            )
        variants[variant] = result
        if variant == "original":
            variants["peer"] = dict(price=central["peer"])
    variants["flat"] = dict(price=price)
    variants["tenPercent"] = dict(price=price * 1.1**5)
    for item in variants.values():
        item["errorPer100"] = 100 * abs(item["price"] - actual["price"]) / price
    row.update(variants=variants, driverShifts=inputs(company, peers, 1))
    return row


def summarize(rows):
    table = {}
    for name in rows[0]["variants"]:
        points = [r["variants"][name] for r in rows]
        errors = [p["errorPer100"] for p in points]
        improvements = [
            r["variants"]["original"]["errorPer100"] - e for r, e in zip(rows, errors)
        ]
        s = dict(
            mae=mean(errors),
            medianError=median(errors),
            meanImprovement=mean(improvements),
            improved=sum(x > 1e-8 for x in improvements),
            worsened=sum(x < -1e-8 for x in improvements),
        )
        # Range of the paired improvement after omitting one issuer in turn.
        s["leaveOneOutImprovement"] = [
            min((sum(improvements) - v) / (len(rows) - 1) for v in improvements),
            max((sum(improvements) - v) / (len(rows) - 1) for v in improvements),
        ]
        if "low" in points[0]:
            s["covered"] = sum(
                p["low"] <= r["actual"] <= p["high"] for r, p in zip(rows, points)
            )
            for m in (
                "revenueGrowthErrorPP",
                "operatingMarginErrorPP",
                "shareGrowthErrorPP",
            ):
                obs = [p[m] for p in points if m in p]
                s[m] = {"count": len(obs), "mae": mean(obs) if obs else None}
        table[name] = s
    return table


def main():
    formations, outcomes = load("formation"), load("outcomes")
    report = {}
    for year, p in formations.items():
        by_cik = {a["cik"]: a for a in outcomes[year]}
        issuers = [r["cik"] for r in p["companies"]]
        if (
            len(issuers) != len(set(issuers))
            or set(issuers) != set(by_cik)
            or len(outcomes[year]) != len(issuers)
        ):
            raise ValueError("Expected exactly one matched observation for each issuer")
        peer_margin = median(p["peerGrossMargins"].values())
        rows = [one_company(c, by_cik[c["cik"]], peer_margin) for c in p["companies"]]
        report[year] = dict(
            summary=summarize(rows),
            driverCoverage={
                f: sum(f in r["driverShifts"] for r in rows)
                for f in VARIANTS["combined"]
            },
            rows=rows,
        )
    (ROOT / "cloud-cycle-score.json").write_text(
        json.dumps(report, indent=2, allow_nan=False) + "\n"
    )


if __name__ == "__main__":
    main()
