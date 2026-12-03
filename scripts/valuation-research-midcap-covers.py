import concurrent.futures
import csv
import gzip
import hashlib
import io
import json
import re
import subprocess
import sys
from pathlib import Path
from zipfile import ZipFile

from valuation_research_share_cover import verify_share_cover

archive = Path(sys.argv[1])
roster = json.loads(Path(sys.argv[2]).read_text())
small_cap = "--small-cap" in sys.argv[3:]
if small_cap:
    plan = json.loads((archive / "original-filing-plan.json").read_text())
    planned = {(row["cik"], row["accession"]) for row in plan["records"]}
    eligible = [row for row in roster if row["disposition"] == "candidate"
                and row["evidence"]["price"]["status"] == "verified"
                and (row["filing"]["issuerId"], row["filing"]["accession"]) in planned]
    if len({row["filing"]["accession"] for row in eligible}) != len(eligible):
        raise ValueError("Multiple priced share classes on one filing cover require reconciliation.")
else:
    eligible = [row for row in roster if row["disposition"] == "candidate" and row["priceLead"]]
target = {row["filing"]["accession"]: row for row in eligible}
with ZipFile(archive / "compact/2023q3.zip") as files, files.open("sub.txt") as stream:
    headers = {row["adsh"]: row for row in csv.DictReader(io.TextIOWrapper(stream), delimiter="\t") if row["adsh"] in target}

cache = archive / "filed-covers"
cache.mkdir(exist_ok=True)

def verify_cover(accession):
    holding = target[accession]
    filing = holding["filing"]
    header = headers[accession]
    instance = header["instance"]
    if not re.fullmatch(r"[a-zA-Z0-9_.-]+\.xml", instance):
        raise ValueError(f"Invalid XBRL document name for {accession}")
    url = f"https://www.sec.gov/Archives/edgar/data/{int(filing['issuerId'])}/{accession.replace('-', '')}/{instance}"
    file = cache / f"{accession}.xml.gz"
    original = archive / "original-statements" / file.name
    if small_cap and original.exists():
        raw = gzip.decompress(original.read_bytes())
    elif file.exists():
        raw = gzip.decompress(file.read_bytes())
    elif small_cap:
        return {"accession": accession, "ticker": holding["ticker"], "status": "cover-unavailable", "source": url}
    else:
        response = subprocess.run(["curl", "-fsSL", "-A", "AmberStocks research@amberstocks.com",
                                   "--max-time", "28", url], check=False, capture_output=True)
        if response.returncode != 0:
            return {"accession": accession, "ticker": holding["ticker"], "status": "cover-unavailable", "source": url}
        raw = response.stdout
        file.write_bytes(gzip.compress(raw, mtime=0))
    expected_venue = holding["evidence"]["price"]["venue"] if small_cap else holding["priceLead"]["venue"]
    status, exact_period, symbols, venues, share_records = verify_share_cover(
        raw, filing["issuerId"], filing["periodEnd"], filing["acceptedAt"], holding["ticker"], expected_venue,
        infer_us_exchange=small_cap and expected_venue is None,
    )
    return {"accession": accession, "ticker": holding["ticker"], "status": status, "source": url,
            "sha256": hashlib.sha256(raw).hexdigest(), "exactPeriodEnd": exact_period, "filedSymbols": symbols,
            "filedVenues": venues, "shareRecords": share_records}

with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
    covers = list(pool.map(verify_cover, sorted(target)))
print(json.dumps({"filingCovers": covers}, indent=2))
