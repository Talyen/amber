import concurrent.futures
import hashlib
import json
import subprocess
import sys
from pathlib import Path
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

archive = Path(sys.argv[1])
roster = json.loads(Path(sys.argv[2]).read_text())
include_unpriced = "--include-unpriced" in sys.argv[3:]
issuers = {str(int(row["filing"]["issuerId"])).encode() for row in roster
           if row["disposition"] == "candidate" and (include_unpriced or row["priceLead"])}
cache = archive / "compact"
cache.mkdir(exist_ok=True)
source = "https://www.sec.gov/files/dera/data/financial-statement-data-sets"
quarters = [f"{year}q{quarter}" for year in range(2020, 2024) for quarter in range(1, 5)
            if "2020q2" <= f"{year}q{quarter}" <= "2023q3"]

def digest(path):
    sha = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            sha.update(block)
    return sha.hexdigest()

def compact(quarter):
    url = f"{source}/{quarter}.zip"
    preserved = quarter == "2023q3"
    raw_file = archive / ("sec-financial-2023q3.zip" if preserved else quarter + ".raw.zip")
    if not preserved:
        subprocess.run(["curl", "-fsSL", "-A", "AmberStocks research@amberstocks.com",
                        "--retry", "1", "--max-time", "120", url, "-o", str(raw_file)], check=True)
    sha = digest(raw_file)
    target = cache / f"{quarter}.zip"
    pending = target.with_suffix(".part")
    with ZipFile(raw_file) as raw, ZipFile(pending, "w") as reduced:
        with raw.open("sub.txt") as stream:
            header = next(stream)
            names = header.strip().split(b"\t")
            forms = {b"10-K", b"10-K/A", b"10-Q", b"10-Q/A"}
            cik_column, form_column, filed_column = (names.index(n) for n in (b"cik", b"form", b"filed"))
            sub = []
            for row in stream:
                values = row.split(b"\t", filed_column + 1)
                if len(values) <= filed_column or values[cik_column] not in issuers:
                    continue
                if values[form_column] in forms and values[filed_column] <= b"20230929":
                    sub.append(row)
            accessions = {row.partition(b"\t")[0] for row in sub}
            reduced.writestr(ZipInfo("sub.txt"), b"".join([header, *sub]), compress_type=ZIP_DEFLATED)
        with raw.open("num.txt") as stream:
            header = next(stream)
            num = [row for row in stream if row.partition(b"\t")[0] in accessions]
            reduced.writestr(ZipInfo("num.txt"), b"".join([header, *num]), compress_type=ZIP_DEFLATED)
    pending.replace(target)
    print(f"{quarter} {len(sub)} filings {len(num)} facts", file=sys.stderr, flush=True)
    if not preserved:
        raw_file.unlink()
    return {"quarter": quarter, "source": url, "sourceSha256": sha, "subsetSha256": digest(target),
            "filings": len(sub), "facts": len(num)}

with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
    results = list(pool.map(compact, quarters))
print(json.dumps({"cutoff": "2023-09-29", "candidateIssuers": len(issuers), "archives": results}, indent=2))
