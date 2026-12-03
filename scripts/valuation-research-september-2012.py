"""Freeze a seven-year development cohort from September 2012 SEC schedules."""

import argparse
from collections import defaultdict
from datetime import date
from decimal import Decimal
import gzip
import json
from pathlib import Path
import re
import runpy

from lxml import html

HERE = Path(__file__).resolve().parent
FORM = runpy.run_path(str(HERE / "valuation-research-public-fair-value-formation.py"))
READ = FORM["READ"]
RESEARCH = HERE.parent / "research" / "valuation"
REGISTER = RESEARCH / "fair-value-september-2012-seven-year-registration.json"


def identity(name):
    name = re.sub(r"\([a-z]\)", "", name, flags=re.I).lstrip("* ").strip()
    share_class = re.search(r"\bClass ([A-Z0-9]+)\b", name, re.I)
    issuer = re.sub(r"\(?\bClass [A-Z0-9]+\b\)?", " ", name, flags=re.I)
    issuer = re.sub(r"^The ", "", issuer, flags=re.I)
    return FORM["company_name"](issuer), share_class[1].upper() if share_class else "COMMON"


def holdings(source, spec, report_date):
    document = html.fromstring(FORM["checked"](source, spec["sha256"]))
    assert report_date.strftime("%B %d, %Y") in " ".join(document.text_content().split())
    rows = []
    for row in document.xpath("//table[not(.//table)]/tr|//table[not(.//table)]/tbody/tr"):
        cells = [" ".join(cell.text_content().split()) for cell in row.xpath("./td|./th")]
        cells = [value for value in cells if value not in ("", "$", "*", "^")]
        if cells:
            rows.append(cells)
    start = rows.index(spec["start"])
    end = next(i for i in range(start + 1, len(rows)) if rows[i][0].startswith("Total Common Stocks"))
    positions = []
    scale = spec["valueScale"]
    for cells in rows[start + 1:end]:
        if len(cells) != 3 or not all(re.fullmatch(r"[\d,]+", cell) for cell in cells[1:]):
            continue
        name, shares, value = cells
        positions.append((name, int(shares.replace(",", "")), int(value.replace(",", "")) * scale))
    assert 490 <= len(positions) <= 515
    assert all(shares > 0 and value > 0 for _, shares, value in positions)
    reported_total = int(rows[end][-1].replace(",", "")) * scale
    assert 2 * abs(sum(value for _, _, value in positions) - reported_total) <= (len(positions) + 1) * scale
    return positions


def rounded_price(shares, value):
    return (Decimal(value) / shares).quantize(Decimal(".01"))


def supplemental_shares(formation, rows, rules):
    share_tag = "WeightedAverageNumberOfDilutedSharesOutstanding"
    sources = rules.get("shareSources", {})
    recovered = {}
    for row in rows:
        issuer = row["issuerId"]
        if issuer not in sources:
            continue
        pin = sources[issuer]
        raw = gzip.decompress((formation / pin["file"]).read_bytes())
        assert FORM["HASH"](raw) == pin["sha256"], issuer
        document = json.loads(raw)
        assert str(document["cik"]).zfill(10) == issuer
        filing = row["filing"]
        qtrs, minimum, maximum = (1, 70, 110) if filing["form"] == "10-Q" else (4, 345, 385)
        fiscal_end = date.fromisoformat(filing["periodEnd"])
        periods = defaultdict(set)
        for fact in document["facts"]["us-gaap"].get(share_tag, {}).get("units", {}).get("shares", []):
            if fact["accn"] != filing["accession"] or fact["form"] != filing["form"] or fact["filed"] != filing["filed"]:
                continue
            end = date.fromisoformat(fact["end"])
            days = (end - date.fromisoformat(fact["start"])).days + 1
            date_gap = (fiscal_end - end).days
            if minimum <= days <= maximum and (abs(date_gap) <= 7 or 345 <= date_gap <= 385):
                periods[FORM["BROAD"]["sec_month"](end)].add(fact["val"])
        if len(periods) == 2 and all(len(xs) == 1 and min(xs) > 0 for xs in periods.values()):
            recovered[filing["accession"]] = [[share_tag, end, qtrs, next(iter(values))]
                                              for end, values in sorted(periods.items())]
    return recovered


def prepare(formation, financials):
    rules = READ(REGISTER)
    FORM["BROAD"]["registration"]()
    report_date = date.fromisoformat(rules["formationFundReportDate"])
    day = date.fromisoformat(rules["formation"])
    assert 0 <= (report_date - day).days <= 3
    source = rules["formationFunds"]
    primary = rules["primaryFund"]
    alternate, = source.keys() - {primary}
    spy, vanguard = [holdings(formation / file, source[file], report_date) for file in (primary, alternate)]
    matches = defaultdict(list)
    for name, shares, value in vanguard:
        matches[identity(name)].append(rounded_price(shares, value))
    names, filings = FORM["filing_catalog"](financials, rules)
    retained, excluded = {}, []
    top = sorted(spy, key=lambda row: (-row[2], row[0]))[:rules["holdingsLimit"]]
    for name, shares, value in top:
        issuer, share_class = identity(name)
        price = rounded_price(shares, value)
        row = {"name": name, "securityId": f"HOLDING:{issuer}:{share_class}",
               "fundValue": value, "formationClose": float(price)}
        if matches[(issuer, share_class)] != [price]:
            excluded.append(row | {"reason": "fund-price-or-class-unresolved"})
            continue
        issuers = names[issuer]
        if len(issuers) != 1:
            excluded.append(row | {"reason": "unresolved-filing-identity"})
            continue
        cik, = issuers
        row["issuerId"] = cik
        if cik in retained:
            excluded.append(row | {"reason": "smaller-listed-class"})
            continue
        ordered = sorted(filings[cik], key=lambda f: (f["periodEnd"], f["accepted"]), reverse=True)
        current = ordered[0]
        if current["sic"] == 0 or 6000 <= current["sic"] < 7000 or current["sic"] in rules["excludedCommoditySics"]:
            excluded.append(row | {"reason": "outside-operating-scope", "sic": current["sic"]})
            continue
        if any(f["form"].endswith("/A") and f["periodEnd"] == current["periodEnd"] for f in ordered):
            excluded.append(row | {"reason": "amended-comparable-filing"})
            continue
        annual = {f["periodEnd"]: f for f in ordered if f["form"] == "10-K"}
        years = sorted(annual.values(), key=lambda f: f["periodEnd"], reverse=True)[:3]
        retained[cik] = row | {"filing": current, "years": years}
    rows = list(retained.values())
    return FORM["extract_candidates"](formation, financials, REGISTER, rules, rows, excluded,
                                      additional_shares=supplemental_shares(formation, rows, rules))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    phase = parser.add_subparsers(dest="phase", required=True)
    extract = phase.add_parser("extract")
    extract.add_argument("formation", type=Path)
    extract.add_argument("financials", type=Path)
    freeze = phase.add_parser("freeze")
    freeze.add_argument("financials", type=Path)
    args = parser.parse_args()
    result = (prepare(args.formation, args.financials) if args.phase == "extract"
              else FORM["forecast"](args.financials, REGISTER))
    print(json.dumps(result, indent=2, sort_keys=True, allow_nan=False))
