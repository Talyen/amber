"""Reconstruct the December 1996 large-company formation from original reports."""

import argparse
from datetime import date, datetime
from decimal import Decimal
import gzip
import json
from pathlib import Path
import re
import runpy

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research" / "valuation"
REGISTRATION = RESEARCH / "fair-value-december-1996-seven-year-registration.json"
LEGACY = runpy.run_path(str(Path(__file__).with_name("valuation-research-september-2003-formation.py")))
OP = runpy.run_path(str(Path(__file__).with_name("valuation-research-operating-per-share.py")))
READ, HASH, POWER, PRICED = (LEGACY[k] for k in ("READ", "HASH", "POWER", "PRICED"))


def vanguard_positions(body):
    """Join wrapped names in the Vanguard plain-text statements."""
    rows = {}
    pending = None
    for line in body.splitlines():
        if not line.strip():
            continue
        m = re.fullmatch(r"([#* ]{0,6})(\S.*?)\s{2,}(\d[\d,]*)\s+\$?\s*(\d[\d,]*)\s*", line)
        if m:
            name = (pending[1] + " " if pending and len(m[1]) > pending[0] else "") + m[2]
            key = LEGACY["name_key"](name)
            shares, value = (int(m[i].replace(",", "")) for i in (3, 4))
            assert key not in rows or rows[key] == (shares, value), name
            rows[key] = (shares, value)
            pending = None
        elif (continuation := re.fullmatch(r"([#* ]{2,6})(\S.*?)\s*", line)) and not continuation[2].startswith(("<", "-")):
            pending = (len(continuation[1]), continuation[2])
        else:
            pending = None
    return rows


def spy_positions(raw):
    body = raw.split("SCHEDULE OF INVESTMENTS\nDECEMBER 31, 1996", 1)[1].split("Total Investments - (Cost", 1)[0]
    entries = []
    for name, shares, value in re.findall(r"(?m)^\s*(.+?)\s{2,}(\d[\d,]*)\s+\$?\s*(\d[\d,]*)\s*$", body):
        name = re.sub(r"(?:\s*\.\s*){2,}$", "", name).lstrip("#* ").rstrip("* ")
        entries.append((name, int(shares.replace(",", "")), int(value.replace(",", ""))))
    assert len(entries) == 503 and sum(v for _, _, v in entries) == 2_013_053_706
    return sorted(entries, key=lambda record: -record[2])


def filing_record(directory, candidate, day):
    filing = candidate["filing"]
    if filing is None:
        return None
    file = directory / "filings" / (Path(filing["url"]).stem + ".txt.gz")
    raw = gzip.decompress(file.read_bytes())
    assert HASH(raw) == filing["sha256"]
    header, payload = raw.decode("latin-1").split("</SEC-HEADER>", 1)
    def field(pattern):
        match = re.search(pattern, header)
        assert match, (candidate["ticker"], pattern)
        return match[1].strip()
    assert field(r"CENTRAL INDEX KEY:\s*(\d+)").zfill(10) == candidate["cik"]
    assert field(r"ACCESSION NUMBER:\s*(\S+)") == Path(filing["url"]).stem
    assert field(r"CONFORMED SUBMISSION TYPE:\s*(\S+)") == filing["form"]
    filed = datetime.strptime(field(r"FILED AS OF DATE:\s*(\d{8})"), "%Y%m%d").date().isoformat()
    assert filed == filing["filed"] and filed < day
    period_end = datetime.strptime(field(r"CONFORMED PERIOD OF REPORT:\s*(\d{8})"), "%Y%m%d").date()
    if filing["form"] == "10-Q" and (cover := re.search(r"(?i)for the quarterly period ended\s+([a-z]+\s+\d{1,2},\s+1996)", payload)):
        period_end = datetime.strptime(cover[1], "%B %d, %Y").date()
    assert (date.fromisoformat(day) - period_end).days in range(1, 185)
    sic = re.search(r"STANDARD INDUSTRIAL CLASSIFICATION:[^\n]+\[(\d+)\]", header)
    evidence = None
    schedule = None
    months = 3 if filing["form"] == "10-Q" else 12
    for doc in re.findall(r"(?is)<document>(.*?)</document>", payload):
        kind = re.search(r"<TYPE>(\S+)", doc)
        if not kind:
            continue
        if evidence is None and (kind[1] == filing["form"] or kind[1].startswith("EX-13")):
            text = doc.split("<TEXT>", 1)[1].split("</TEXT>", 1)[0]
            match = LEGACY["statement"](text, period_end, months, pre_1998=True)
            if match is not None:
                table, values = match
                evidence = {"document": kind[1], "table": table, "months": months, "values": values}
        if kind[1].startswith("EX-27") and re.search(r"<ARTICLE>\s*5\b", doc):
            end = re.search(r"<PERIOD-END>\s*([A-Z]{3}-\d{2}-\d{4})", doc, re.I)
            income = re.search(r"<NET-INCOME>\s*([-,()\d.]+)", doc)
            revenue = re.search(r"<TOTAL-REVENUES>\s*([-,()\d.]+)", doc)
            sales = re.search(r"<SALES>\s*([-,()\d.]+)", doc)
            if end and income and revenue and datetime.strptime(end[1], "%b-%d-%Y").date() == period_end:
                sales_value = LEGACY["amount"](sales[1]) if sales else 0
                schedule = {"document": kind[1], "netIncome": float(LEGACY["amount"](income[1])),
                            "revenue": float(LEGACY["amount"](revenue[1]) or sales_value)}
    return {"periodEnd": period_end.isoformat(), "sic": int(sic[1]) if sic else None,
            "incomeStatement": evidence, "financialDataSchedule": schedule}


def freeze(directory):
    rules = READ(REGISTRATION)
    day = rules["formation"]
    history = RESEARCH / "history.json"
    assert HASH(history.read_bytes()) == rules["historySha256"]
    for prior in READ(history)["reservations"].values():
        if prior["status"] != "spent":
            assert rules["terminal"] < prior["from"] or day > prior["through"]
    for name, digest in rules["modelInputs"].items():
        assert HASH((RESEARCH / name).read_bytes()) == digest
    filings = {}
    for filename, pin in rules["entryFunds"].items():
        raw = (directory / filename).read_bytes()
        assert HASH(raw) == pin["sha256"]
        filings[filename] = raw.decode("latin-1")
    spy = spy_positions(filings["spy-1996.txt"])
    vanguard_text = filings["voo-1996.txt"].split("500 PORTFOLIO                            SHARES", 1)[1]
    vanguard = vanguard_positions(vanguard_text.split("TOTAL COMMON STOCKS (100.0%)(1)", 1)[0])
    fundamentals = [filing_record(directory, row, day) for row in rules["candidates"]]
    routed = LEGACY["EARLIER"]["route_companies"]([{"sic": x["sic"] if x else None, "businessFacts": {}} for x in fundamentals])
    included, excluded = [], []
    for candidate, position, source, route in zip(rules["candidates"], spy[:30], fundamentals, routed, strict=True):
        name, shares, value = position
        assert position == (candidate["name"], candidate["shares"], candidate["value"])
        ticker = candidate["ticker"]
        price = (Decimal(value) / shares * 16).to_integral_value() / 16
        assert abs(price * shares - value) <= Decimal("0.5")
        independent = vanguard.get(rules["entryVanguardKeys"].get(ticker, LEGACY["name_key"](name)))
        row = {"ticker": ticker, "issuerId": candidate["cik"], "securityId": "legacy:" + ticker,
               "name": name, "weight": value, "formationClose": float(price), "route": route,
               "filing": candidate["filing"], "source": source}
        if not independent or abs(price * independent[0] - 1000 * independent[1]) > 500:
            reason = "formation-mark-unconfirmed"
        elif ticker in rules["historicalNonOperating"] or route["route"] != "operating":
            reason = "outside-operating-model"
        elif not source:
            reason = "original-filing-unavailable"
        else:
            statement, schedule = source["incomeStatement"], source["financialDataSchedule"]
            if ((statement and statement["values"]["netIncome"][0][0] <= 0) or
                    (schedule and schedule["netIncome"] <= 0)):
                reason = "reported-loss"
            elif not statement and (not schedule or schedule["revenue"] <= 0):
                reason = "comparable-profit-unavailable"
            else:
                evidence = statement["values"] if statement else {}
                if "operatingIncome" in evidence:
                    end = date.fromisoformat(source["periodEnd"])
                    periods = (end, end.replace(year=end.year - 1))
                    row["facts"] = {term: {**LEGACY["period"](periods[i], statement["months"]),
                                            **{k: evidence[k][0][i] for k in ("revenue", "operatingIncome")}}
                                    for i, term in enumerate(("current", "prior"))}
                else:
                    row["facts"] = None
                terms = READ(RESEARCH / "fair-value-earnings-power-registration.json")["model"]
                row["signals"] = POWER["signals"](row["facts"], terms)
                included.append(row)
                continue
        excluded.append({**row, "reason": reason})
    center, measures = forecast_operators(included, day)
    return {"role": rules["role"], "formation": day, "terminal": rules["terminal"], "center": center,
            "registrationSha256": HASH(REGISTRATION.read_bytes()), "eligible": measures, "excluded": excluded}


def forecast_operators(included, day, *, use_comparable_shares=False):
    center = POWER["weighted_center"]([{**row, "marketCap": row["weight"]} for row in included])
    reg = READ(OP["REGISTRATION"])
    tuned = READ(RESEARCH / "fair-value-priced-growth-score.json")["models"]
    current = READ(RESEARCH / "fair-value-operating-per-share-score.json")["assumptions"]
    share_limit = reg["maximumAbsoluteLogShareGrowth"]
    def bounded_share_growth(change):
        return max(-share_limit, min(share_limit, change["logShareGrowth"]))

    observed = [(bounded_share_growth(r["shareEvidence"]), r["weight"]) for r in included
                if use_comparable_shares and r.get("shareEvidence")]
    share_center = PRICED["weighted_median"](observed) if observed else 0.0
    features = PRICED["formation_rows"](included, center, "weight", reg["minimumOperatingMargin"])
    for row, inputs in zip(included, features, strict=True):
        row.update(inputs)
        share_evidence = row.get("shareEvidence") if use_comparable_shares else None
        share_signal = bounded_share_growth(share_evidence) - share_center if share_evidence else 0.0
        row["features"] = (inputs["relativeRevenueGrowth"], inputs["relativeMarginGrowth"], inputs["logMultiplePremium"], share_signal)
        row["shareEvidence"] = share_evidence
        row["variants"] = {}
        for method, source in (("pricedGrowth", "growthHurdle"), ("revenueAndMargins", "earningsExpansion")):
            recipe = tuned[source]
            fitted = PRICED["Terms"](*(recipe[key] for key in PRICED["Terms"]._fields))
            row["variants"][method] = {str(h): row["price"] * (1 + recipe["assumedAnnualGrowth"]) ** h *
                                       PRICED["factor"](row, h, fitted, recipe["approach"]) for h in reg["horizons"]}
    return center, OP["forecast_book"]({day: included}, current, reg)[day]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("formation_sources", type=Path)
    print(json.dumps(freeze(parser.parse_args().formation_sources), indent=2))
