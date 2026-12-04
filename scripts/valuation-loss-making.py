"""Five-year development test for revenue-producing, loss-making operating companies.

Run from the repository root with Python 3. Invoke 'freeze' with the local research
archive present, or 'score' with the portable formation and outcome packets.
"""

import argparse
import hashlib
import json
from collections import defaultdict
from datetime import date, datetime
from pathlib import Path
from statistics import mean, median

RESEARCH = Path("research/valuation")
ARCHIVE = Path(".valuation-backtest")
PREFIX = "loss-making-five-year-"
VINTAGES = ("2014q3", "2020q2", "2020q3", "2021q1")


def read(name):
    return json.loads((RESEARCH / (PREFIX + name + ".json")).read_text())


def write(name, data):
    (RESEARCH / (PREFIX + name + ".json")).write_text(
        json.dumps(data, indent=2, allow_nan=False) + "\n"
    )


def clamp(value, low, high):
    return max(low, min(value, high))


def quantile(values, q):
    values = sorted(values)
    index = (len(values) - 1) * q
    i = int(index)
    return values[i] + (values[min(i + 1, len(values) - 1)] - values[i]) * (index - i)


def parse_time(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def fingerprint(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def from_evidence(e, cutoff):
    latest, annuals, quote, shares = (
        e[k] for k in ("latest", "annuals", "quote", "marketCapShares")
    )
    if not (latest and quote and shares and annuals):
        return
    if (
        parse_time(latest["acceptedAt"]) > cutoff
        or parse_time(shares["acceptedAt"]) > cutoff
    ):
        raise ValueError("Future filing in formation evidence")
    if quote["date"] != cutoff.date().isoformat():
        return
    sic = latest.get("sic")
    if (
        latest["cik"] == "0001617406"
    ):  # Park Hotels files as a hotel REIT under SIC 7011.
        return
    if not sic or 6000 <= sic < 6800 or latest.get("incorporationCountry") != "US":
        return
    a = annuals[-1]
    for item in annuals:
        for series in item["evidence"].values():
            for fact in series:
                if parse_time(fact["acceptedAt"]) > cutoff:
                    raise ValueError("Future input fact")
    end = date.fromisoformat(a["periodEndDate"])
    if (
        a["periodEndDate"] != latest["periodEnd"]
        or not 0 <= (cutoff.date() - end).days <= 185
    ):
        return
    if any(
        a.get(k) is None
        for k in (
            "operatingIncome",
            "netIncome",
            "cashAndEquiv",
            "totalDebt",
            "revenue",
        )
    ):
        return
    sales, price, units = a["revenue"], quote["price"], shares["value"] / 1e6
    if min(sales, price, units) <= 0 or units * price < 1000:
        return
    prior = []
    for old in annuals[:-1]:
        years = (end - date.fromisoformat(old["periodEndDate"])).days / 365.25
        if 0.74 <= years <= 2.26 and (old.get("revenue") or 0) > 0:
            prior.append((abs(years - 1), years, old))
    if not prior:
        return
    _, years, old = min(prior, key=lambda o: o[:2])
    growth = (sales / old["revenue"]) ** (1 / years) - 1
    return dict(
        date=quote["date"],
        ticker=quote["ticker"],
        cik=latest["cik"],
        security=e["securityId"],
        sic=sic,
        end=a["periodEndDate"],
        accession=latest["accession"],
        accepted=latest["acceptedAt"],
        sales=sales,
        growth=growth,
        ebit=a["operatingIncome"],
        net=a["netIncome"],
        cash=a["cashAndEquiv"],
        debt=a["totalDebt"],
        shares=units,
        price=price,
    )


def freeze():
    groups = defaultdict(dict)
    counts = {}
    for vintage in VINTAGES:
        for folder in sorted(
            (ARCHIVE / ("operating-size-horizons-" + vintage)).glob("*-freeze")
        ):
            manifest = json.loads((folder / "manifest.json").read_text())
            path = folder / "evidence.jsonl"
            if fingerprint(path) != manifest["evidenceSha256"]:
                raise ValueError(path)
            key = vintage + "/" + folder.name
            counts[key] = dict(
                roster=manifest["originalHoldings"],
                evidence=manifest["evidenceSha256"],
                matched=0,
            )
            for line in path.read_text().splitlines():
                row = from_evidence(
                    json.loads(line), parse_time(manifest["decisionAt"])
                )
                if row:
                    counts[key]["matched"] += 1
                    groups[row["date"]].setdefault(row["cik"], row)
    if len(counts) != 12:
        raise ValueError("Incomplete development archive")
    eligible = []
    for day, by_cik in sorted(groups.items()):
        profitable = [
            p
            for p in by_cik.values()
            if min(p["ebit"], p["net"]) > 0
            and p["price"] * p["shares"] + p["debt"] - p["cash"] > 0
        ]
        for r in by_cik.values():
            if min(r["ebit"], r["net"]) > 0:
                continue
            for digits in (2, 1, 0):
                peers = [
                    p
                    for p in profitable
                    if str(p["sic"]).zfill(4)[:digits]
                    == str(r["sic"]).zfill(4)[:digits]
                ]
                if len(peers) >= 5:
                    break
            if len(peers) < 5:
                raise ValueError("Insufficient cross-sectional peers")
            r["peers"] = dict(
                n=len(peers),
                sicDigits=digits,
                margin=[
                    quantile([p["ebit"] / p["sales"] for p in peers], q)
                    for q in (0.25, 0.5, 0.75)
                ],
                multiple=median(
                    (p["price"] * p["shares"] + p["debt"] - p["cash"]) / p["sales"]
                    for p in peers
                ),
            )
            eligible.append(r)
    write(
        "formation",
        dict(
            archives=counts,
            companies=sorted(eligible, key=lambda r: (r["date"], r["cik"])),
        ),
    )


def project(r, scenario, *, retention_shift=0.0, margin_shift=0.0, cash_shift=0.0, trace=False):
    # Dollars and shares in millions. Operating expenses include share compensation
    # as an economic expense. Only new external financing issues additional shares.
    rate = (0.13, 0.11, 0.09)[scenario]
    stable_growth = 0.025
    growth = clamp(r["growth"], -0.30, 0.80) + (-0.10, 0, 0.10)[scenario]
    peer_margin = clamp(r["peers"]["margin"][scenario], 0.02, 0.40)
    target = clamp(peer_margin + margin_shift, 0.02, 0.40)
    sales, units, cash, debt = (r[k] for k in ("sales", "shares", "cash", "debt"))
    start_margin = r["ebit"] / sales
    tail = []
    funding = 0
    for year in range(1, 11):
        g = growth + (stable_growth - growth) * (year - 1) / 9
        g += retention_shift * min((year - 1) / 3, (10 - year) / 6)
        increase = sales * g
        sales += increase
        margin = start_margin + (target - start_margin) * min(
            year / (9, 7, 5)[scenario], 1
        )
        op = sales * margin
        reinvestment = max(0, increase) / (1.25, 2, 3)[scenario]
        if year <= 5:
            pretax = op - 0.05 * debt
            if year == 5 and trace:
                cash4, shares4 = cash, units
                cash_flow5 = pretax - 0.25 * max(0, pretax) - reinvestment
            cash += pretax - 0.25 * max(0, pretax) - reinvestment
            cash += cash_shift * sales * (5 - year) / 4
            if cash < 0:
                issue_price = (
                    r["price"] * (1.10 ** (year - 1)) * (0.5, 0.75, 0.9)[scenario]
                )
                funding += -cash
                units += -cash / issue_price
                cash = 0
            if year == 5:
                sales5, margin5 = sales, margin
        else:
            tail.append(op - 0.25 * max(0, op) - reinvestment)
    terminal = (
        sales * (1 + stable_growth) * target * 0.75
        - sales * stable_growth / (1.25, 2, 3)[scenario]
    ) / (rate - stable_growth)
    ev5 = (
        sum(cf / (1 + rate) ** i for i, cf in enumerate(tail, 1))
        + terminal / (1 + rate) ** 5
    )
    value = max(0, ev5 + cash - debt) / units
    peer = max(0, r["peers"]["multiple"] * sales5 + cash - debt) / units
    if scenario == 0 and funding > 0.5 * r["price"] * r["shares"]:
        value = 0
    result = dict(value=value, peer=peer, revenue=sales5, margin=margin5, shares=units)
    if trace:
        result.update(cash4=cash4, shares4=shares4, cashFlow5=cash_flow5,
                      netCash5=cash - debt, continuation5=ev5)
    return result


def summarize(rows):
    def average(field):
        by_issuer = defaultdict(list)
        for r in rows:
            if field in r:
                by_issuer[r["cik"]].append(r[field])
        if by_issuer:
            return round(mean(mean(values) for values in by_issuer.values()), 3)

    fields = (
        "modelError",
        "peerError",
        "marketError",
        "flatError",
        "coverage",
        "growthErrorPP",
        "marginErrorPP",
        "dilutionErrorPP",
    )
    return dict(
        rows=len(rows),
        issuers=len({r["cik"] for r in rows}),
        endpoints=sum("modelError" in r for r in rows),
        scoredIssuers=len({r["cik"] for r in rows if "modelError" in r}),
        counts={f: sum(f in r for r in rows) for f in fields},
        **{f: average(f) for f in fields},
    )


def score():
    observations = read("outcomes")["observations"]
    outcomes = {(r["date"], r["cik"]): r for r in observations}
    if len(outcomes) != len(observations):
        raise ValueError("Duplicate outcome for an issuer and date")
    report = {}
    for panel in ("formation", "cloud"):
        rows = []
        for r in read(panel)["companies"]:
            a = outcomes[(r["date"], r["cik"])]
            low, base, high = [project(r, i) for i in range(3)]
            share = r["price"]
            row = dict(
                cik=r["cik"],
                ticker=r["ticker"],
                date=r["date"],
                fast=r["growth"] >= 0.2,
                operatingLoss=r["ebit"] <= 0,
                kind=a["kind"],
                start=share,
                base=base["value"],
                low=min(low["value"], base["value"], high["value"]),
                high=max(low["value"], base["value"], high["value"]),
                peer=base["peer"],
                market=share * 1.1**5,
                forecastRevenue=base["revenue"],
                forecastOperatingMargin=base["margin"],
                forecastShares=base["shares"],
            )
            if "price" in a:
                row["actual"] = a["price"]
                row["flatError"] = 100 * abs(share - a["price"]) / share
                for key, label in [
                    ("base", "model"),
                    ("peer", "peer"),
                    ("market", "market"),
                ]:
                    row[label + "Error"] = 100 * abs(row[key] - a["price"]) / share
                row["coverage"] = int(row["low"] <= a["price"] <= row["high"])
            if "revenue" in a:
                row["growthErrorPP"] = 100 * abs(
                    (base["revenue"] / r["sales"]) ** 0.2
                    - (a["revenue"] / r["sales"]) ** (1 / a["years"])
                )
            if "margin" in a:
                row["marginErrorPP"] = 100 * abs(base["margin"] - a["margin"])
            if "shares" in a:
                row["dilutionErrorPP"] = 100 * abs(
                    (base["shares"] / r["shares"]) ** 0.2
                    - (a["shares"] / r["shares"]) ** (1 / a["years"])
                )
                row["heavy"] = a["shares"] / r["shares"] >= 1.5
            rows.append(row)
        subsets = {
            "all": rows,
            "growth20": [r for r in rows if r["fast"]],
            "operatingLoss": [r for r in rows if r["operatingLoss"]],
            "netLossOnly": [r for r in rows if not r["operatingLoss"]],
            "heavyDilution": [r for r in rows if r.get("heavy")],
            "cashOrStockAcquisition": [r for r in rows if r["kind"] == "acquisition"],
            "cancelled": [r for r in rows if r["kind"] == "cancellation"],
        }
        report[panel] = {
            "summary": {k: summarize(v) for k, v in subsets.items()},
            "byDate": {
                d: summarize([r for r in rows if r["date"] == d])
                for d in sorted({r["date"] for r in rows})
            },
            "rows": rows,
        }
    write("score", report)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["freeze", "score"])
    command = parser.parse_args().command
    if command == "freeze":
        freeze()
    else:
        score()
