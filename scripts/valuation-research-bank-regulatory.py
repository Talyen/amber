"""Locate historical holding-company reports and check the filed capital basis."""

from collections import Counter, defaultdict
import csv
from datetime import date, datetime
from decimal import Decimal, ROUND_HALF_UP
import gzip
from hashlib import sha256
from io import BytesIO, TextIOWrapper
import json
from pathlib import Path
import re
import sys


ARCHIVE = Path(".valuation-backtest/snapshots/objects")
CHICAGO_FED = "https://www.chicagofed.org/~/media/others/banking/financial-institution-reports/bhc-data/"


def preserve(data):
    digest = sha256(data).hexdigest()
    path = ARCHIVE / digest
    if path.exists():
        if sha256(path.read_bytes()).hexdigest() != digest:
            raise ValueError(f"Corrupt evidence object {digest}")
    else:
        with path.open("xb") as target:
            target.write(data)
    return {"sha256": digest, "bytes": len(data)}


def legal_name_key(name):
    words = re.findall(r"[A-Z0-9]+", name.upper().replace("&", " AND "))
    abbreviations = {"CORPORATION": "CORP", "INCORPORATED": "INC", "COMPANY": "CO"}
    return "".join(abbreviations.get(word, word) for word in words)


def read_reports(directory, period):
    report_date = date.fromisoformat(period)
    filename = f"bhcf{report_date:%y%m}.csv"
    data = (directory / f"{filename}.gz").read_bytes()
    names = defaultdict(dict)
    reports = {}
    with TextIOWrapper(gzip.GzipFile(fileobj=BytesIO(data)), encoding="utf-8-sig", newline="") as file:
        for row in csv.DictReader(file):
            if row["RSSD9999"] != report_date.strftime("%Y%m%d"):
                continue
            rssd = row["RSSD9001"]
            if not rssd.isdecimal() or rssd in reports:
                raise ValueError(f"Invalid or repeated RSSD {rssd} for {period}")
            reports[rssd] = row
            candidate = {"rssd": rssd, "filedLegalName": row["RSSD9017"], "filedShortName": row["RSSD9010"],
                         "consolidatedY9cAssetsReported": int(row["BHCK2170"] or 0) > 0}
            for name in (row["RSSD9017"], row["RSSD9010"]):
                if name:
                    names[legal_name_key(name)][rssd] = candidate
    if not reports:
        raise ValueError(f"Missing exact reporting period {period} in {filename}")
    return names, reports, {"source": CHICAGO_FED + filename, "archive": preserve(data), "reportingEntities": len(reports)}


def find_candidates(formation, names):
    for equity in formation["equities"]:
        candidates = sorted(names.get(legal_name_key(equity["name"]), {}).values(), key=lambda row: row["rssd"])
        if not candidates:
            status = "no-filed-name-match"
        elif len(candidates) > 1:
            status = "ambiguous-filed-name"
        elif candidates[0]["consolidatedY9cAssetsReported"]:
            status = "unique-consolidated-report-lead"
        else:
            status = "unique-name-without-consolidated-report"
        source_key = {"securityId": equity["securityId"]} if "securityId" in equity else {"sourceRow": equity["sourceRow"]}
        yield {**source_key, "fundFiledName": equity["name"], "status": status, "candidates": candidates}


def reconcile_capital(review, case, reports, decision_closes):
    report = reports[review["holdingCompanyRssd"]]
    if legal_name_key(report["RSSD9017"]) != legal_name_key(review["issuer"]) or case["decisionAt"] not in decision_closes:
        raise ValueError("Regulatory review has a different institution or an unregistered decision")
    numerator, denominator = (int(report[case[field]]) for field in ("numeratorField", "denominatorField"))
    if numerator <= 0 or denominator <= 0:
        raise ValueError(f"Missing capital or risk-weighted assets for {case['period']}")
    computed = Decimal(numerator) / Decimal(denominator) * 100
    archived_ratio = Decimal(report[case["ratioField"]])
    filed_ratio = Decimal(case["filedRatioPct"])
    if computed.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP) != filed_ratio or \
       archived_ratio.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP) != filed_ratio:
        raise ValueError(f"Reported and reconstructed capital ratios disagree for {case['period']}")
    decision = datetime.fromisoformat(case["decisionAt"].replace("Z", "+00:00"))
    filing_was_public = (datetime.fromisoformat(case["acceptedAt"]) < decision and
                         date.fromisoformat(case["filedOn"]) < decision.date())
    return {**case, "capitalThousandsUsd": numerator, "riskWeightedAssetsThousandsUsd": denominator,
            "archiveRatioPct": str(archived_ratio), "recomputedRatioPct": str(computed.quantize(Decimal("0.0001"))),
            "corroboratingFilingBeforeDecision": filing_was_public}


def recover(roster_path, source_directory, review_path):
    roster_bytes = roster_path.read_bytes()
    roster = json.loads(roster_bytes)
    roster_object = roster["detail"]["sha256"]
    roster_detail = (ARCHIVE / roster_object).read_bytes()
    if roster["fund"] != "KRE" or sha256(roster_detail).hexdigest() != roster_object:
        raise ValueError("The original KRE decision roster is unavailable or unverified")
    frozen = json.loads(gzip.decompress(roster_detail))
    review_bytes = review_path.read_bytes()
    review = json.loads(review_bytes)
    decision_closes = {row["decisionAt"] for row in frozen}
    cases = {case["period"]: case for case in review["cases"]}
    sources = {}
    details = []
    capital = []
    for period in sorted({row["holdingsDate"] for row in frozen} | cases.keys()):
        names, reports, source = read_reports(source_directory, period)
        sources[period] = source
        for formation in frozen:
            if formation["holdingsDate"] == period:
                holdings = list(find_candidates(formation, names))
                details.append({"decisionAt": formation["decisionAt"], "reportingPeriod": period,
                                "holdings": holdings})
        if period in cases:
            capital.append(reconcile_capital(review, cases[period], reports, decision_closes))
    return {"schemaVersion": 1, "mode": "regulatory-identity-and-capital-coverage", "fund": "KRE",
            "rosterReceiptSha256": sha256(roster_bytes).hexdigest(), "sourceReviewSha256": sha256(review_bytes).hexdigest(),
            "scriptSha256": sha256(Path(__file__).read_bytes()).hexdigest(), "sources": sources,
            "policy": "Dated name matches to historical reports are identity leads pending SEC issuer and security verification. Consolidated Y-9C asset presence identifies the filing basis. The regulator's historical files can include revisions. Use the corroborating filing timestamp for the documented comparison and require original dated evidence at formation for each modeled fact.",
            "formations": [{"decisionAt": row["decisionAt"], "reportingPeriod": row["reportingPeriod"],
                            "equityRows": len(row["holdings"]), "coverage": dict(sorted(Counter(
                                item["status"] for item in row["holdings"]).items()))} for row in details],
            "capitalComparison": {"issuerCik": review["issuerCik"], "holdingCompanyRssd": review["holdingCompanyRssd"],
                                  "bankSubsidiaryRssd": review["bankSubsidiaryRssd"], "periods": capital},
            "detail": preserve(gzip.compress((json.dumps(details, separators=(",", ":")) + "\n").encode(), mtime=0))}


if __name__ == "__main__":
    if len(sys.argv) != 5:
        raise SystemExit("Usage: valuation-research-bank-regulatory.py KRE_ROSTER_RECEIPT HISTORICAL_FILES SOURCE_REVIEW NEW_RECEIPT")
    roster, sources, source_review, output = map(Path, sys.argv[1:])
    if output.exists():
        raise SystemExit(f"Receipt already exists: {output}")
    result = recover(roster, sources, source_review)
    with output.open("x", encoding="utf-8") as receipt:
        receipt.write(json.dumps(result, indent=2) + "\n")
