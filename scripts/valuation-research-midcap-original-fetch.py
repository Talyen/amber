import concurrent.futures
import gzip
import hashlib
import json
import re
import subprocess
import sys
import time
from pathlib import Path
from xml.etree import ElementTree

archive = Path(sys.argv[1])
plan = json.loads((archive / "original-filing-plan.json").read_text())
files = archive / "original-statements"
files.mkdir(exist_ok=True)

def fetch(record):
    accession, cik, instance = (record[key] for key in ("accession", "cik", "instance"))
    if not (re.fullmatch(r"\d{10}-\d{2}-\d{6}", accession) and re.fullmatch(r"\d{10}", cik)
            and re.fullmatch(r"[a-zA-Z0-9_.-]+\.xml", instance)):
        raise ValueError(f"Invalid plan record {record}")
    url = f"https://www.sec.gov/Archives/edgar/data/{int(cik)}/{accession.replace('-', '')}/{instance}"
    destination = files / f"{accession}.xml.gz"
    cover = archive / "filed-covers" / destination.name
    if destination.exists():
        raw = gzip.decompress(destination.read_bytes())
    elif cover.exists():
        raw = gzip.decompress(cover.read_bytes())
    else:
        time.sleep(0.45)
        response = subprocess.run(["curl", "-fsSL", "-A", "AmberStocks research@amberstocks.com",
                                   "--max-time", "25", url], check=False, capture_output=True)
        if response.returncode:
            return {"accession": accession, "source": url, "status": "unavailable"}
        raw = response.stdout
    try:
        doc = ElementTree.fromstring(raw)
    except ElementTree.ParseError:
        return {"accession": accession, "source": url, "status": "not-xbrl-xml"}
    if not destination.exists():
        pending = destination.with_suffix(".part")
        pending.write_bytes(gzip.compress(raw, mtime=0))
        pending.replace(destination)
    def fields(tag):
        return sorted({item.text.strip() for item in doc.findall("{*}" + tag) if item.text})
    return {"accession": accession, "source": url, "sha256": hashlib.sha256(raw).hexdigest(), "status": "retained",
            "reportedEntityIds": fields("EntityCentralIndexKey"), "reportedPeriodEnds": fields("DocumentPeriodEndDate")}

with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
    result = list(pool.map(fetch, plan["records"]))
print(json.dumps({"planSha256": hashlib.sha256((archive / "original-filing-plan.json").read_bytes()).hexdigest(),
                  "sources": result}, indent=2))
