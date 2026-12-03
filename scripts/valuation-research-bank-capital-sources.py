"""Archive the balance-sheet extracts needed for the dated KRE capital review."""

import csv
from datetime import date, datetime
import gzip
from hashlib import sha256
import io
import json
from pathlib import Path
import re
import subprocess
import sys
from zipfile import ZipFile
from zoneinfo import ZoneInfo


ARCHIVE = Path(".valuation-backtest/snapshots/objects")
SEC_BASE = "https://www.sec.gov/files/dera/data/financial-statement-data-sets/"
TAGS = set("""
StockholdersEquity CommonStockholdersEquity CommonStockValue CommonStockSharesIssued CommonStockSharesOutstanding
EntityCommonStockSharesOutstanding PreferredStockIncludingAdditionalPaidInCapital PreferredStockCarryingValue
PreferredStockValue PreferredStockValueOutstanding PreferredStockSharesIssued PreferredStockSharesOutstanding
AdditionalPaidInCapital AdditionalPaidInCapitalPreferredStock AdditionalPaidInCapitalCommonStock
TreasuryStockValue TreasuryStockShares RetainedEarningsAccumulatedDeficit AccumulatedOtherComprehensiveIncomeLossNetOfTax
UnearnedEmployeeStockOwnershipPlanShares StockholdersEquityOther TemporaryEquityCarryingAmountAttributableToParent
RedeemablePreferredStockCarryingAmount NoncontrollingInterestInConsolidatedEntity
""".split())


def original(receipt_path):
    data = receipt_path.read_bytes()
    receipt = json.loads(data)
    obj = (ARCHIVE / receipt["detail"]["sha256"]).read_bytes()
    if sha256(obj).hexdigest() != receipt["detail"]["sha256"]:
        raise ValueError("Corrupt original bank filing ledger")
    return sha256(data).hexdigest(), receipt, json.loads(gzip.decompress(obj))


def wanted_filings(mode, cohorts):
    batches = {}
    for period in cohorts:
        if mode == "outcomes" and period["horizon"] != 5:
            continue
        for row in period["rows" if mode == "formation" else "cases"]:
            evidence = row["evidence"]
            filing = row["filing" if mode == "formation" else "target"]
            if not filing or evidence and evidence["commonShares"] and evidence["commonBook"]:
                continue
            filed_on = date.fromisoformat(filing["filed"])
            quarter = f"{filed_on.year}q{(filed_on.month - 1) // 3 + 1}.zip"
            accession = filing["accession"]
            if not re.fullmatch(r"\d{10}-\d{2}-\d{6}", accession):
                raise ValueError("Invalid original SEC accession")
            basics = {"cik": row["cik"], "period": filing["periodEnd"], "form": filing["form"], "filed": filing["filed"],
                      "acceptedAt": filing["acceptedAt"]}
            group = batches.setdefault(quarter, {})
            if group.setdefault(accession, basics) != basics:
                raise ValueError(f"Conflicting intake for {accession}")
    return batches


def rows_in(source, member):
    with io.TextIOWrapper(source.open(member), encoding="utf-8-sig", errors="strict", newline="") as data:
        yield from csv.DictReader(data, delimiter="\t", quoting=csv.QUOTE_NONE)


def extract(source, wanted):
    accessions = {}
    for row in rows_in(source, "sub.txt"):
        accession = row["adsh"]
        if accession not in wanted:
            continue
        case = wanted[accession]
        if (row["cik"].zfill(10), row["period"], row["form"]) != (case["cik"], case["period"].replace("-", ""), case["form"]):
            raise ValueError(f"SEC submission disagrees with the frozen original: {accession}")
        details = {"period": case["period"], "balanceLines": [], "numbers": []}
        if row["filed"] != case["filed"].replace("-", ""):
            accepted = datetime.fromisoformat(row["accepted"].split(".")[0]).replace(tzinfo=ZoneInfo("America/New_York"))
            admitted = datetime.fromisoformat(case["acceptedAt"].replace("Z", "+00:00"))
            if abs((accepted - admitted).total_seconds()) >= 60:
                raise ValueError(f"Different accepted submission for {accession}")
            details["dateDisagreement"] = {"bulkFiled": datetime.strptime(row["filed"], "%Y%m%d").date().isoformat(),
                                           "catalogFiled": case["filed"]}
        accessions[accession] = details
    for row in rows_in(source, "pre.txt"):
        case = accessions.get(row["adsh"])
        if case is not None and row["stmt"] == "BS":
            case["balanceLines"].append({"report": int(row["report"]), "line": int(row["line"]), "tag": row["tag"],
                                         "version": row["version"], "label": row["plabel"], "sign": -1 if row["negating"] == "1" else 1})
    for row in rows_in(source, "num.txt"):
        case = accessions.get(row["adsh"])
        segments = row.get("segments", "")
        common_stock_dimension = (row["tag"] == "CommonStockSharesOutstanding" and
                                  segments in ("EquityComponents=CommonStock; ", "EquityComponents=CommonStock;",
                                               "ClassOfStock=CommonStock; ", "ClassOfStock=CommonStock;"))
        if case is None or row["tag"] not in TAGS or row["qtrs"] != "0" or row["uom"] not in ("USD", "shares") or \
           row["ddate"] != case["period"].replace("-", "") or (segments and not common_stock_dimension) or row.get("coreg") or not row["value"]:
            continue
        numeric = {"tag": row["tag"], "version": row["version"], "unit": row["uom"], "value": row["value"]}
        if common_stock_dimension:
            numeric["commonStockDimension"] = segments.strip()
        case["numbers"].append(numeric)
    return {"accessions": accessions, "missingAccessions": sorted(set(wanted) - set(accessions))}


def capture(mode, receipt_path, output, known_receipt_paths):
    receipt_sha, receipt, cohorts = original(receipt_path)
    batches = wanted_filings(mode, cohorts)
    known = {}
    for path in known_receipt_paths:
        fixed = json.loads(path.read_bytes())["bulkSources"]
        for name, digest in fixed.items():
            if known.setdefault(name, digest) != digest:
                raise ValueError(f"Archived bulk source disagrees for {name}")
    output.mkdir(parents=True, exist_ok=True)
    for filename, batch in sorted(batches.items()):
        destination = output / (filename + ".json.gz")
        if destination.exists():
            cached = json.loads(gzip.decompress(destination.read_bytes()))
            if cached["schemaVersion"] != 2 or cached["baseReceiptSha256"] != receipt_sha or cached["requested"] != sorted(batch):
                raise ValueError(f"Existing extract has different inputs: {destination}")
            continue
        url = SEC_BASE + filename
        if filename in known:
            path = ARCHIVE / known[filename]
            checksum = sha256()
            with path.open("rb") as original_zip:
                for block in iter(lambda: original_zip.read(1024 * 1024), b""):
                    checksum.update(block)
            digest = checksum.hexdigest()
            if digest != known[filename]:
                raise ValueError(f"Original archive checksum mismatch for {filename}")
            with ZipFile(path) as source:
                details = extract(source, batch)
        else:
            data = subprocess.check_output(["curl", "-fsSL", "--max-time", "120", "-A", "AmberStocks research@amberstocks.com", url])
            digest = sha256(data).hexdigest()
            with ZipFile(io.BytesIO(data)) as source:
                details = extract(source, batch)
        document = {"schemaVersion": 2, "mode": mode, "baseReceiptSha256": receipt_sha, "source": url,
                    "archiveSha256": digest, "requested": sorted(batch), **details}
        data = gzip.compress(json.dumps(document, separators=(",", ":"), sort_keys=True).encode(), mtime=0)
        with destination.open("xb") as saved:
            saved.write(data)
        print(filename, len(details["accessions"]), "of", len(batch), "original balance-sheet records", flush=True)


if __name__ == "__main__":
    if len(sys.argv) < 5 or sys.argv[1] not in ("formation", "outcomes"):
        raise SystemExit("Usage: valuation-research-bank-capital-sources.py formation|outcomes BASE_RECEIPT OUTPUT_DIR KNOWN_BASE_RECEIPTS...")
    capture(sys.argv[1], Path(sys.argv[2]), Path(sys.argv[3]), list(map(Path, sys.argv[4:])))
