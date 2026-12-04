"""Replay the June 2019 formation-only sales efficiency experiment."""
import json
from pathlib import Path
from statistics import median

ROOT = Path(__file__).resolve().parents[1] / "research/valuation"
STABLE = .025


def clamp(value, low, high):
    return min(max(value, low), high)


def forecast(company, peers, persistence, conversion, relative_efficiency):
    sales, shares, cash, debt, entry = (company[k] for k in ("sales", "shares", "cash", "debt", "price"))
    start_margin = company["ebit"] / sales
    target = clamp(median(p["ebit"] / p["sales"] for p in peers), .02, .40)
    multiple = median((p["shares"] * p["price"] - p["cash"] + p["debt"]) / p["sales"] for p in peers)
    growth = clamp(company["growth"], -.30, .80)
    for year in range(1, 6):
        g = growth + (STABLE - growth) * (year - 1) / 9
        increase = sales * g
        sales += increase
        margin = start_margin + (target - start_margin) * year / 7
        pretax = sales * margin - .05 * debt
        cash += pretax - .25 * max(0, pretax) - max(0, increase) / 2
        if cash < 0:
            shares += -cash / (entry * 1.1 ** (year - 1) * .75)
            cash = 0
    net_cash = cash - debt
    initial_margin = margin - .25 * max(0, margin) - max(0, g / (1 + g)) / 2
    mature_margin = conversion * company["gross"] / company["sales"]

    def continuation(factor):
        revenue, rate, value = sales, g, 0.
        for year in range(1, 11):
            rate = STABLE + factor * (rate - STABLE) if year < 10 else STABLE
            revenue *= 1 + rate
            cash_margin = initial_margin + (mature_margin - initial_margin) * min(1, year / 5)
            value += revenue * cash_margin / 1.11 ** year
        value += revenue * (1 + STABLE) * mature_margin / (.11 - STABLE) / 1.11 ** 10
        return max(0, value + net_cash) / shares

    factor = clamp(persistence * relative_efficiency, .5, .95)
    return dict(ticker=company["ticker"], entry=entry, netCash5=net_cash, shares5=shares,
                revenue5=sales, persistence=factor, control=continuation(persistence),
                efficiency=continuation(factor), peer=max(0, multiple * sales + net_cash) / shares,
                tenPercent=entry * 1.1**5)


def freeze(packet):
    companies = packet["companies"]
    assert all(c["filed"] <= packet["formation"] and c["priorSales"] > 0 for c in companies)
    eligible = [c for c in companies if c["price"] * c["shares"] >= 1000]
    peers = [c for c in eligible if min(c["net"], c["ebit"]) > 0]
    conversion = []
    for p in peers:
        assert p["capexRows"] and p["gross"] > 0
        conversion.append((p["cfo"] - sum(v for _, v in p["capexRows"]) - p["sbc"] + .0375*p["debt"]) / p["gross"])
    conversion = clamp(median(conversion), 0, 1)
    retained = []
    efficiency = {}
    for c in companies:
        prior = c["priorSales"] / c["earlierSales"] - 1
        if prior >= .10:
            retained.append((c["growth"] - STABLE) / (prior - STABLE))
        if c["priorSM"] and c["priorGross"] is not None:
            efficiency[c["ticker"]] = (c["gross"] - c["priorGross"]) / c["priorSM"]
    persistence = clamp(median(retained), .5, .95)
    middle = median(efficiency.values())
    rows = [forecast(c, peers, persistence, conversion, efficiency.get(c["ticker"], middle) / middle)
            for c in eligible if min(c["net"], c["ebit"]) <= 0]
    return dict(formation=packet["formation"], testEnd="2024-06-28", pooledPersistence=persistence,
                peerCashConversion=conversion, rosterMedianEfficiency=middle, efficiencyByTicker=efficiency,
                profitablePeers=[p["ticker"] for p in peers], forecasts=rows)


if __name__ == "__main__":
    data = json.loads((ROOT / "sales-efficiency-inputs.json").read_text())
    print(json.dumps(freeze(data), indent=2))
