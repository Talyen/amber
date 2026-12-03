"""Cache SEC filing metadata for the frozen development pilot's issuer cohort."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
from re import fullmatch
import subprocess
from threading import Lock
import time


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("decision_directory", type=Path)
    parser.add_argument("catalog_directory", type=Path)
    parser.add_argument("--from", dest="from_date", type=date.fromisoformat, default=date(2018, 1, 1))
    parser.add_argument("--through", dest="through_date", type=date.fromisoformat, default=date(2026, 1, 1))
    args = parser.parse_args()
    if args.from_date > args.through_date:
        parser.error("--from must precede or equal --through")
    manifest = json.loads((args.decision_directory / "manifest.json").read_bytes())
    rows = (args.decision_directory / "decisions.jsonl").read_bytes()
    if manifest["schemaVersion"] != 2 or sha256(rows).hexdigest() != manifest["artifacts"]["decisions.jsonl"]:
        raise SystemExit("The pilot decision ledger does not match its freeze.")
    records = [json.loads(line) for line in rows.splitlines()]
    ciks = sorted({row["issuerId"] for row in records if row["route"] == "operating" and row["issuerId"]})
    if not ciks or any(not fullmatch(r"\d{10}", cik) for cik in ciks):
        raise SystemExit("The operating issuer roster is missing or invalid.")

    args.catalog_directory.mkdir(parents=True, exist_ok=True)
    user_agent = os.environ.get("SEC_USER_AGENT") or "AmberStocks research@amberstocks.com"
    pace = Lock()
    next_call = 0.0

    def read_remote(filename):
        nonlocal next_call
        path = args.catalog_directory / filename
        if path.exists():
            return json.loads(path.read_bytes())
        with pace:
            time.sleep(max(0, next_call - time.monotonic()))
            next_call = time.monotonic() + 0.25
        result = subprocess.run(
            ["curl", "-fsSL", "--compressed", "--retry", "2", "--max-time", "45", "-A", user_agent,
             f"https://data.sec.gov/submissions/{filename}"],
            check=True, capture_output=True,
        )
        content = json.loads(result.stdout)
        with path.open("xb") as target:
            target.write(result.stdout)
        return content

    def collect(cik):
        root = f"CIK{cik}.json"
        sources = [root]
        try:
            filing = read_remote(root)
            if int(filing["cik"]) != int(cik):
                raise ValueError("CIK mismatch")
            for archive in filing["filings"]["files"]:
                filename = archive["name"]
                if not (archive["filingFrom"] <= args.through_date.isoformat() and archive["filingTo"] >= args.from_date.isoformat()):
                    continue
                if not fullmatch(rf"CIK{cik}-submissions-\d+\.json", filename):
                    raise ValueError("Unexpected SEC catalog filename")
                read_remote(filename)
                sources.append(filename)
            return cik, {"status": "available", "sources": sources}
        except (subprocess.CalledProcessError, ValueError, KeyError) as error:
            return cik, {"status": "incomplete", "detail": str(error), "sources": sources}

    with ThreadPoolExecutor(6) as workers:
        results = dict(workers.map(collect, ciks))
    receipt = {
        "retrievedAt": datetime.now(timezone.utc).isoformat(),
        "decisionLedgerSha256": sha256(rows).hexdigest(),
        "catalogWindow": {"from": args.from_date.isoformat(), "through": args.through_date.isoformat()},
        "results": results,
    }
    (args.catalog_directory / "receipts.json").write_text(json.dumps(receipt, indent=2) + "\n")
    print(f"{sum(row['status'] == 'available' for row in results.values())} of {len(ciks)} filing catalogs available.")


if __name__ == "__main__":
    main()
