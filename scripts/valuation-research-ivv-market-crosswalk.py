"""Match frozen IVV holdings to dated share-class identifiers using two SEC filings."""

import argparse
from collections import Counter, defaultdict
from datetime import datetime
from decimal import Decimal
from functools import lru_cache
from hashlib import sha256
import json
from pathlib import Path
import re
import unicodedata
import xml.etree.ElementTree as ET


RESEARCH = Path(__file__).resolve().parents[1] / "research/valuation"
MANAGERS = {
    "0000093751": {"2014": "003", "2015": "003", "2020": "002"},
    "0000102909": {"2014": "011", "2015": "011", "2020": "006"},
}
ABBREVIATIONS = {"INTL": "INTERNATIONAL", "HLDGS": "HOLDINGS", "HLDG": "HOLDING", "GRP": "GROUP",
                 "FINL": "FINANCIAL", "SVCS": "SERVICES"}
LEGAL_SUFFIXES = {"CO", "COMPANY", "CORP", "CORPORATION", "INC", "INCORPORATED", "LTD", "LIMITED",
                  "PLC", "LLC", "LP", "NV", "AG", "SA"}
CLASS = re.compile(r"\b(?:CLASS|CL)\s+([A-Z0-9]{1,3})\b")


def digest(raw):
    return sha256(raw).hexdigest()


def checked(path, expected):
    raw = path.read_bytes()
    if digest(raw) != expected:
        raise ValueError(f"Source digest changed: {path}.")
    return raw


def encode(value):
    return (json.dumps(value, indent=2) + "\n").encode()


def xml(raw):
    document = ET.fromstring(raw)
    for node in document.iter():
        node.tag = node.tag.split("}")[-1]
    return document


@lru_cache(maxsize=32768)
def name_key(name):
    name = unicodedata.normalize("NFKD", name.upper()).encode("ascii", "ignore").decode()
    name = CLASS.sub("", name.replace("(THE)", "").replace("&", " AND "))
    words = re.findall(r"[A-Z0-9]+", name.replace("'", ""))
    if words and words[0] == "THE":
        words.pop(0)
    while words and words[-1] in LEGAL_SUFFIXES:
        words.pop()
    return "".join(ABBREVIATIONS.get(word, word) for word in words)


def valid_cusip(cusip):
    if not isinstance(cusip, str) or cusip == "000000000" or not re.fullmatch(r"[A-Z0-9*@#]{8}[0-9]", cusip):
        return False
    alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ*@#"
    values = [alphabet.index(letter) * (1 + index % 2) for index, letter in enumerate(cusip[:8])]
    return (sum(value // 10 + value % 10 for value in values) + int(cusip[-1])) % 10 == 0


def source_report(sources, cik, period, cutoff):
    catalog_name = f"CIK{cik}-submissions-{MANAGERS[cik][period[:4]]}.json"
    catalog_raw = (sources / catalog_name).read_bytes()
    catalog = json.loads(catalog_raw)
    candidates = [(accepted, accession, form) for form, end, accepted, accession in zip(
        *(catalog[key] for key in ("form", "reportDate", "acceptanceDateTime", "accessionNumber")), strict=True)
        if form in {"13F-HR", "13F-HR/A"} and end == period and accepted <= cutoff]
    if not candidates:
        raise ValueError(f"No public report for {cik} at {period}.")
    accepted, accession, form = max(candidates)
    folder = sources / accession
    index_name = accession + "-index.htm"
    index_raw = (folder / index_name).read_bytes()
    prefix = f"https://www.sec.gov/Archives/edgar/data/{int(cik)}/{accession.replace('-', '')}/"
    matching = {document for row in re.findall(rb"<tr>.*?</tr>", index_raw, re.S | re.I)
                if b"INFORMATION TABLE" in row
                for document in re.findall(rb'href="[^"]*/([A-Za-z0-9_.-]+\.xml)"', row)}
    if len(matching) != 1:
        raise ValueError(f"Information table is ambiguous: {accession}.")
    (filename,) = (value.decode() for value in matching)
    cover_raw = (folder / "primary_doc.xml").read_bytes()
    cover = xml(cover_raw)
    reported = datetime.strptime(cover.findtext(".//coverPage/reportCalendarOrQuarter"), "%m-%d-%Y").date().isoformat()
    if (cover.findtext(".//credentials/cik") != cik or cover.findtext(".//submissionType") != form or reported != period
            or (form == "13F-HR/A" and cover.findtext(".//amendmentType") != "RESTATEMENT")):
        raise ValueError(f"Report cover does not bind to the full dated table: {accession}.")
    table_raw = (folder / filename).read_bytes()
    rows = xml(table_raw).findall("./infoTable")
    if (len(rows) != int(cover.findtext(".//tableEntryTotal")) or
            sum(int(row.findtext("value")) for row in rows) != int(cover.findtext(".//tableValueTotal"))):
        raise ValueError(f"Information table does not reconcile to its summary: {accession}.")

    by_security = defaultdict(list)
    for row in rows:
        cusip = row.findtext("cusip", "")
        shares = int(row.findtext("shrsOrPrnAmt/sshPrnamt"))
        value = int(row.findtext("value"))
        if (row.findtext("shrsOrPrnAmt/sshPrnamtType") == "SH" and shares > 0 and value > 0 and
                not row.findtext("putCall") and valid_cusip(cusip)):
            by_security[(cusip, name_key(row.findtext("nameOfIssuer")), row.findtext("titleOfClass"))].append((shares, value))
    by_name = defaultdict(list)
    by_cusip = defaultdict(list)
    for (cusip, name, title), lots in by_security.items():
        shares = sum(shares for shares, _ in lots)
        allowance = 500 * len(lots)
        if allowance * 20 <= shares:
            value_usd = 1000 * sum(value for _, value in lots)
            record = (cusip, title, shares, value_usd, allowance)
            by_name[name].append(record)
            by_cusip[cusip].append(record)
    return (by_name, by_cusip), {
        "cik": cik, "accession": accession, "acceptedAt": accepted, "form": form, "tableRows": len(rows),
        "catalog": {"url": f"https://data.sec.gov/submissions/{catalog_name}", "sha256": digest(catalog_raw)},
        "index": {"url": prefix + index_name, "sha256": digest(index_raw)},
        "cover": {"url": prefix + "primary_doc.xml", "sha256": digest(cover_raw)},
        "table": {"url": prefix + filename, "sha256": digest(table_raw)},
    }


def matches(records, holding):
    specified = CLASS.search(holding["name"].upper())
    possible = set()
    for cusip, title, shares, value, tolerance in records:
        inferred = CLASS.search(title.upper())
        if specified and inferred and inferred[1] != specified[1]:
            continue
        spread = abs(shares * holding["valueUsd"] - value * holding["shares"])
        # Compare quoted USD marks to the cent, allowing each source's reported-value rounding.
        value_rounding = shares * holding["roundingUsd"] + tolerance * holding["shares"]
        if spread <= value_rounding + Decimal("0.005") * shares * holding["shares"]:
            possible.add(cusip)
    return possible


def match_rows(holdings, indexes):
    rows = []
    for holding in holdings:
        name = name_key(holding["name"])
        left, right = (matches(by_name.get(name, []), holding) for by_name, _ in indexes)
        candidates = left | right
        cusip = None
        if len(candidates) == 1:
            candidate = next(iter(candidates))
            if all(matches(by_cusip.get(candidate, []), holding) for _, by_cusip in indexes):
                cusip = candidate
        status = ("matched" if cusip else "ambiguous" if len(candidates) > 1
                  else "single-manager" if candidates else "unmatched")
        rows.append({"holdingKey": holding["holdingKey"], "cusip": cusip, "status": status,
                     "nameAndPriceCandidatesByManager": [sorted(left), sorted(right)]})
    counts = Counter(row["cusip"] for row in rows if row["cusip"])
    for row in rows:
        if counts[row["cusip"]] > 1:
            row.update(cusip=None, status="repeated-cusip-in-roster")
    return rows


def coverage(strategies, matched):
    result = {}
    for name, strategy in strategies.items():
        intended = strategy["intended"]
        included = [row for row in intended if row["securityId"] in matched]
        result[name] = {"intended": len(intended), "matched": len(included),
                        "matchedWeightPct": round(100 * sum(row["weight"] for row in included), 6)}
    return result


def replay(sources, local, scope_index):
    scope_raw = (RESEARCH / "market-expansion-scope-receipt.json").read_bytes()
    scope = json.loads(scope_raw)
    portfolio_raw = (RESEARCH / "market-expansion-portfolio-receipt.json").read_bytes()
    portfolios = json.loads(portfolio_raw)
    if portfolios["marketScopeSha256"] != digest(scope_raw):
        raise ValueError("Frozen portfolio weights refer to a different scope.")
    frozen = {row["id"]: row for row in portfolios["formations"]}
    by_formation = defaultdict(dict)
    for line in checked(scope_index, scope["indexSha256"]).splitlines():
        row = json.loads(line)
        by_formation[row["formation"]][row["holdingKey"].split(":")[-1]] = row
    reports = []
    identities = []
    for formation in scope["formations"]:
        if formation["holdingsFund"] != "IVV":
            continue
        fund = formation["id"]
        roster = json.loads(checked(RESEARCH / "cohorts" / fund / "roster.json", formation["rosterSha256"]))
        if roster["publishedAt"] != formation["publishedAt"] or roster["holdingsDate"] != formation["holdingsDate"]:
            raise ValueError(f"Dated holdings changed for {fund}.")
        holdings = []
        for row in roster["rows"]:
            if row["asset"] != "common-stock":
                continue
            original = by_formation[fund][str(row["row"])]
            if original["name"] != row["name"] or not original["candidateEquity"]:
                raise ValueError(f"Cannot tie IVV class to the original holding: {fund}/{row['row']}.")
            holdings.append({**row, "holdingKey": original["holdingKey"], "roundingUsd": Decimal("0.5")})
        if len(holdings) != formation["equityCandidates"]:
            raise ValueError(f"Missing original IVV equity rows: {fund}.")
        indexes, pins = zip(*(source_report(sources, cik, formation["holdingsDate"], formation["decisionAt"])
                              for cik in MANAGERS))
        rows = match_rows(holdings, indexes)
        identified = {row["holdingKey"] for row in rows if row["cusip"]}
        weights = frozen[fund]["intendedWeightsSha256"]
        strategies = json.loads(checked(local / "snapshots/objects" / weights, weights))
        reports.append({"id": fund, "holdingsDate": formation["holdingsDate"], "decisionAt": formation["decisionAt"],
                        "holdings": len(holdings), "sources": pins,
                        "status": dict(sorted(Counter(row["status"] for row in rows).items())),
                        "intendedWeightsSha256": weights, "portfolioCoverage": coverage(strategies, identified)})
        identities.extend({"formation": fund, **row} for row in rows)
    return reports, identities, scope, digest(scope_raw), digest(portfolio_raw)


def corroborate_control(sources, local, scope):
    formation = next(row for row in scope["formations"] if row["id"] == "spy-2020q2")
    # This later-filed N-PORT is a label check only, never an IVV selection input.
    location = local / "pilot-spy-2020q2/inputs" / f"2020-06-30-spy-{formation['accession']}.xml"
    document = xml(checked(location, formation["holdingsSourceSha256"]))
    roster = document.findall(".//invstOrSec")
    holdings = []
    for row in roster:
        if (row.findtext("assetCat") == "EC" and row.findtext("payoffProfile") == "Long" and
                row.findtext("units") == "NS" and row.findtext("curCd") == "USD" and row.findtext("fairValLevel") == "1"):
            holdings.append({"holdingKey": str(len(holdings)), "name": row.findtext("name"),
                             "filedCusip": row.findtext("cusip"),
                             "shares": Decimal(row.findtext("balance")), "valueUsd": Decimal(row.findtext("valUSD")),
                             "roundingUsd": Decimal("0.005")})
    indexes, pins = zip(*(source_report(sources, cik, formation["holdingsDate"], formation["publishedAt"])
                          for cik in MANAGERS))
    inferred = match_rows(holdings, indexes)
    matched = [(row["cusip"], reference["filedCusip"]) for row, reference in zip(inferred, holdings, strict=True) if row["cusip"]]
    paired = [(actual, expected) for actual, expected in matched if valid_cusip(expected)]
    return {"id": formation["id"], "holdingsDate": formation["holdingsDate"],
            "referenceSha256": formation["holdingsSourceSha256"], "eligibleHoldings": len(holdings),
            "matched": len(matched), "matchesWithoutFiledCusip": len(matched) - len(paired),
            "filedCusipAgreements": sum(actual == expected for actual, expected in paired),
            "filedCusipDisagreements": sum(actual != expected for actual, expected in paired), "sources": pins}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sources", type=Path)
    parser.add_argument("private_archive", type=Path)
    parser.add_argument("scope_index", type=Path)
    parser.add_argument("output_index", type=Path)
    args = parser.parse_args()
    reports, identities, scope, scope_digest, portfolio_digest = replay(args.sources, args.private_archive, args.scope_index)
    control = corroborate_control(args.sources, args.private_archive, scope)
    if not control["filedCusipAgreements"] or control["filedCusipDisagreements"]:
        raise ValueError("The independent control has no verified agreement or contains a conflicting CUSIP.")
    index = b"".join((json.dumps(row, separators=(",", ":")) + "\n").encode() for row in identities)
    with args.output_index.open("xb") as output:
        output.write(index)
    receipt = {"schemaVersion": 1, "mode": "formation-only-holdings-crosswalk", "marketScopeSha256": scope_digest,
               "marketPortfolioReceiptSha256": portfolio_digest, "indexSha256": digest(index),
               "matched": sum(row["status"] == "matched" for row in identities), "equityPositions": len(identities),
               "formations": reports, "control": control}
    print(encode(receipt).decode(), end="")
