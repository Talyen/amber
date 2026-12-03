"""Freeze operating-company forecasts from a roster public before the decision date.

The roster is a lagged fund report. The independently dated fund report supplies
retrospective marks for the decision session, not membership information.
"""
import argparse
from datetime import datetime
import json
from pathlib import Path
import re
import runpy
from xml.etree import ElementTree

from lxml import html

SCRIPTS = Path(__file__).resolve().parent
FORMATION = runpy.run_path(str(SCRIPTS / "valuation-research-public-fair-value-formation.py"))
BROAD = FORMATION["BROAD"]
READ, HASH = FORMATION["READ"], FORMATION["HASH"]


def checked(directory, spec):
    path = directory / spec["file"]
    raw = path.read_bytes()
    if HASH(raw) != spec["sha256"]:
        raise ValueError(f"Unexpected source digest for {path}")
    return path, raw


def roster_and_filings(directory, financials, rules):
    roster_path, _ = checked(directory, rules["roster"])
    _, header = checked(directory, rules["rosterHeader"])
    accepted = re.search(rb"<ACCEPTANCE-DATETIME>(\d{14})", header)
    if not accepted or datetime.strptime(accepted.group(1).decode(), "%Y%m%d%H%M%S") >= datetime.fromisoformat(rules["decisionCutoffLocal"]):
        raise ValueError("Roster acceptance must precede the decision close")
    roster = ElementTree.parse(roster_path)
    if (roster.findtext(".//{*}regCik"), roster.findtext(".//{*}repPdDate")) != (rules["roster"]["cik"], rules["roster"]["reportDate"]):
        raise ValueError("Wrong roster filer or reporting date")
    mark_path, _ = checked(directory, rules["formationMarks"])
    marks = FORMATION["FUND_MARKS"](mark_path, rules["formation"], rules["formationMarks"]["cik"])
    corroboration_path, corroboration_raw = checked(directory, rules["formationMarksCorroboration"])
    corroboration_spec = rules["formationMarksCorroboration"]
    if ElementTree.fromstring(corroboration_raw).findtext(".//{*}seriesId") != corroboration_spec["series"]:
        raise ValueError("Wrong corroborating fund series")
    corroborating_marks = FORMATION["FUND_MARKS"](corroboration_path, rules["formation"], corroboration_spec["cik"])
    eligible_marks = FORMATION["FUND_MARKS"](roster_path, rules["roster"]["reportDate"], rules["roster"]["cik"])
    holdings = []
    for holding in roster.findall(".//{*}invstOrSec"):
        node = holding.find("{*}identifiers/{*}isin")
        if node is None:
            continue
        security = "ISIN:" + node.get("value")
        if security not in eligible_marks:
            continue
        holdings.append({"name": holding.findtext("{*}name"), "securityId": security,
                         "fundValue": float(holding.findtext("{*}valUSD"))})
    holdings.sort(key=lambda row: (-row["fundValue"], row["securityId"]))
    names, filings = FORMATION["filing_catalog"](financials, rules)
    rows, excluded, retained = [], [], set()
    for holding in holdings[:rules["holdingsLimit"]]:
        security = holding["securityId"]
        close = marks.get(security)
        if close is None:
            excluded.append(holding | {"reason": "missing-formation-mark"})
            continue
        row = holding | {"formationClose": float(close)}
        if corroborating_marks.get(security) != close:
            excluded.append(row | {"reason": "missing-or-disagreeing-corroborating-mark"})
            continue
        matches = names[FORMATION["company_name"](row["name"])]
        if len(matches) != 1:
            excluded.append(row | {"reason": "unresolved-filing-identity"})
            continue
        issuer, = matches
        if issuer in retained:
            excluded.append(row | {"reason": "smaller-listed-class", "issuerId": issuer})
            continue
        ordered = sorted(filings[issuer], key=lambda f: (f["periodEnd"], f["accepted"]), reverse=True)
        current = ordered[0]
        years = list({f["periodEnd"]: f for f in reversed(ordered) if f["form"] in {"10-K", "10-K/A"}}.values())
        years.sort(key=lambda f: f["periodEnd"], reverse=True)
        if (not current["sic"] or 6000 <= current["sic"] < 7000 or current["form"].endswith("/A")
                or any(f["form"].endswith("/A") and f["periodEnd"] == current["periodEnd"] for f in ordered)):
            excluded.append(row | {"reason": "nonoperating-or-amended-source", "issuerId": issuer, "sic": current["sic"]})
            continue
        retained.add(issuer)
        rows.append(row | {"issuerId": issuer, "filing": current, "years": years[:3]})
    return rows, excluded


def split_events(directory, rules):
    events = {}
    for spec in rules.get("preFormationSplits", []):
        _, raw = checked(directory, spec)
        body = " ".join(" ".join(html.fromstring(raw).xpath("//body//text()")).split()).casefold()
        if spec["issuerName"].casefold() not in body or spec["ratioText"].casefold() not in body or spec["sessionText"].casefold() not in body:
            raise ValueError(f"Unverified split evidence in {spec['file']}")
        if not spec["published"] <= spec["session"] <= rules["formation"]:
            raise ValueError("Split must be known and effective by the decision close")
        key = (spec["issuerId"], spec["securityId"])
        events.setdefault(key, []).append(spec)
    return events


def extract(directory, financials, registration):
    rules = READ(registration)
    BROAD["registration"]()
    rows, excluded = roster_and_filings(directory, financials, rules)
    day = rules["formation"]
    filings = [{"filing": filing} for row in rows for filing in [row["filing"], *row["years"]]]
    raw = BROAD["extract"]({day: filings}, financials, rules, include_cover_facts=True)
    if "supplementalShareFacts" in rules:
        spec = rules["supplementalShareFacts"]
        _, source = checked(directory, spec)
        _, manifest_source = checked(directory, spec["sourceManifest"])
        manifest = json.loads(manifest_source)
        for accession, facts in json.loads(source).items():
            if accession not in raw["filings"]:
                raise ValueError(f"Supplement contains unselected accession {accession}")
            filing = raw["filings"][accession]
            origin = manifest.get(accession)
            if (not origin or origin["cik"] != filing["cik"].zfill(10) or origin["form"] != filing["form"]
                    or origin["filed"].replace("-", "") != filing["filed"]):
                raise ValueError(f"Supplement source disagrees with original filing {accession}")
            existing = raw["facts"].setdefault(accession, [])
            for fact in facts:
                tag, period, duration, value = fact
                if (tag not in {"EntityCommonStockSharesOutstanding", "WeightedAverageNumberOfDilutedSharesOutstanding"}
                        or not isinstance(value, (int, float)) or value <= 0
                        or not re.fullmatch(r"\d{8}", period) or period > day.replace("-", "")
                        or duration not in {0, 1, 4}):
                    raise ValueError(f"Invalid supplemental share fact for {accession}")
                matches = {item[3] for item in existing if item[:3] == fact[:3]}
                if matches and matches != {value}:
                    raise ValueError(f"Conflicting supplemental share fact for {accession} {tag} {period}")
                if not matches:
                    existing.append(fact)
    for spec in rules.get("combinedDilutedShares", []):
        _, source = checked(directory, spec)
        tree = html.fromstring(source)
        table_rows = tree.xpath('//tr[td[normalize-space(.)=$title]]', title=spec["rowLabel"])
        if len(table_rows) != spec["matchingRows"]:
            raise ValueError(f"Unexpected share table in {spec['file']}")
        table_row = table_rows[spec["rowIndex"]]
        cells = [" ".join(cell.text_content().split()) for cell in table_row.xpath("td")]
        values = [int(cell.replace(",", "")) for cell in cells[1:] if cell and cell.replace(",", "").isdigit()]
        table_text = " ".join(table_row.getparent().text_content().split())
        if values != spec["expectedColumns"] or not all(text in table_text for text in spec["requiredTableText"]):
            raise ValueError(f"Unexpected share columns in {spec['file']}")
        accession = spec["accession"]
        if accession not in raw["filings"] or raw["filings"][accession]["filed"] > day.replace("-", ""):
            raise ValueError(f"Combined share filing is unavailable at formation: {accession}")
        for selection in spec["periods"]:
            value = sum(values[index] for index in selection["columns"]) * spec["unitMultiplier"]
            raw["facts"].setdefault(accession, []).append(["WeightedAverageNumberOfDilutedSharesOutstanding", selection["month"], 1, value])
    supplemental = FORMATION["add_disclosed_facts"](directory, raw, rules)
    splits = split_events(directory, rules)
    prepared = []
    for row in rows:
        shares, basis, annuals = FORMATION["shares_and_annuals"](row, raw, day)
        if shares is None:
            excluded.append(row | {"reason": "unverified-formation-share-count"})
            continue
        factor = 1
        for event in splits.get((row["issuerId"], row["securityId"]), []):
            if row["filing"]["filed"] == event["session"]:
                raise ValueError(f"Ambiguous same-day filing and split for {row['securityId']}")
            if row["filing"]["filed"] < event["session"]:
                factor *= event["newPerOld"]
        cap = row["formationClose"] * shares * factor
        if cap < rules["minimumMarketCap"]:
            excluded.append(row | {"reason": "below-capitalization-threshold", "marketCap": cap})
            continue
        prepared.append(row | {"ticker": row["securityId"], "price": row["formationClose"], "weight": cap,
                               "marketCap": cap, "formationShareFactor": factor, "sizeBasis": basis, "annuals": annuals})
    return raw | {"registrationSha256": HASH(registration.read_bytes()), "inputRows": {day: prepared},
                  "supplementalSources": supplemental, "excluded": excluded}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("registration", type=Path)
    parser.add_argument("sources", type=Path)
    parser.add_argument("financials", type=Path)
    args = parser.parse_args()
    print(json.dumps(extract(args.sources, args.financials, args.registration), indent=2, sort_keys=True, allow_nan=False))


if __name__ == "__main__":
    main()
