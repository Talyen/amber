"""Archive the original annual reports selected by the operating input freeze."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import gzip
import json
import os
from pathlib import Path
import re
from threading import Lock
from time import monotonic, sleep
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
import runpy


STATEMENTS = runpy.run_path(str(Path(__file__).with_name("valuation-research-cyclical-statements.py")))
INPUTS = "reinvestment-input-receipt"
SOURCE_URL = "https://www.sec.gov/Archives/edgar/data"
FILENAME = re.compile(r"[A-Za-z0-9_.%-]+\.html?")
LIMIT = 16_000_000


def time(value):
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        raise ValueError("An original filing timestamp lacks a time zone")
    return parsed


def frozen_inputs():
    receipt, digest = STATEMENTS["load_receipt"](INPUTS)
    cohorts = STATEMENTS["read_archive"](receipt["detail"])
    if [cohort["summary"] for cohort in cohorts] != receipt["formations"]:
        raise ValueError("The operating archive does not match its formation register")
    selected = {}
    for cohort in cohorts:
        cutoff = cohort["summary"]["decisionAt"]
        for row in cohort["rows"]:
            if not row["coherent"]:
                continue
            for review in row["reviews"]:
                accession = review["accession"]
                filing = {"cik": row["issuerId"], "accession": accession, "acceptedAt": review["acceptedAt"]}
                if time(review["acceptedAt"]) >= time(cutoff) or selected.setdefault(accession, filing) != filing:
                    raise ValueError(f"An operating annual disagrees with its frozen source or decision time: {accession}")
    first_decisions = {}
    for cohort in cohorts:
        cutoff = cohort["summary"]["decisionAt"]
        for row in cohort["rows"]:
            if row["coherent"]:
                for review in row["reviews"]:
                    first_decisions.setdefault(review["accession"], cutoff)
    for accession, filing in selected.items():
        filing["firstDecisionAt"] = first_decisions[accession]
    return selected, digest


def verify_acceptance(frozen, declared):
    # The flattened financial statements normalize acceptance to the nearest minute.
    if abs((time(declared) - time(frozen["acceptedAt"])).total_seconds()) > 30:
        raise ValueError(f"Original EDGAR catalog acceptance differs from the frozen input: {frozen['accession']}")
    if time(declared) >= time(frozen["firstDecisionAt"]):
        raise ValueError(f"Original EDGAR acceptance follows the historical formation cutoff: {frozen['accession']}")


def source_locators(selected, search_dirs):
    locations = {}
    for cik in sorted({item["cik"] for item in selected.values()}):
        checked = set()
        for directory in search_dirs:
            for path in sorted(directory.glob(f"CIK{cik}*.json*")):
                if path.name in checked or path.name.endswith(".facts.gz"):
                    continue
                body = path.read_bytes()
                raw = gzip.decompress(body) if path.suffix == ".gz" else body
                catalog = json.loads(raw)
                columns = catalog.get("filings", {}).get("recent", catalog)
                matches = []
                for i, access in enumerate(columns.get("accessionNumber", [])):
                    if access not in selected:
                        continue
                    document, form = (columns[k][i] for k in ("primaryDocument", "form"))
                    if not document or not FILENAME.fullmatch(document) or form not in ("10-K", "10-K/A"):
                        continue
                    if selected[access]["cik"] != cik or str(catalog.get("cik", cik)).zfill(10) != cik:
                        raise ValueError(f"Original EDGAR catalog points to another issuer: {access}")
                    declared = columns["acceptanceDateTime"][i]
                    verify_acceptance(selected[access], declared)
                    if access not in locations:
                        matches.append((access, i, document, form))
                if matches:
                    pin = STATEMENTS["ARCHIVE"](gzip.compress(raw, mtime=0))
                    for access, i, document, form in matches:
                        locations[access] = {"catalogName": path.name.removesuffix(".gz"), "catalog": pin,
                                             "form": form, "reportPeriod": columns["reportDate"][i],
                                             "catalogAcceptedAt": columns["acceptanceDateTime"][i],
                                             "source": f"{SOURCE_URL}/{int(cik)}/{access.replace('-', '')}/{document}"}
                checked.add(path.name)
    return locations


def capture(selected, locations, directory, download):
    directory.mkdir(parents=True, exist_ok=True)
    agent = os.environ.get("SEC_USER_AGENT") or "AmberStocks research@amberstocks.com"
    lock = Lock()
    next_request = monotonic()

    def fetch(item):
        nonlocal next_request
        access, formation_filing = item
        if access not in locations:
            return access, {**formation_filing, "status": "original-catalog-entry-unavailable"}
        location = locations[access]
        filing = {**formation_filing, **location}
        path = directory / (access + ".html.gz")
        if path.exists():
            compressed = path.read_bytes()
            raw = gzip.decompress(compressed)
        elif not download:
            return access, {**filing, "status": "original-html-not-cached"}
        else:
            try:
                with lock:
                    sleep(max(0, next_request - monotonic()))
                    next_request = monotonic() + 0.26
                with urlopen(Request(location["source"], headers={"User-Agent": agent}), timeout=22) as response:
                    raw = response.read(LIMIT + 1)
            except HTTPError as error:
                return access, {**filing, "status": "original-http-error", "httpStatus": error.code}
            except URLError:
                return access, {**filing, "status": "original-network-error"}
            compressed = gzip.compress(raw, mtime=0)
        if not raw or len(raw) > LIMIT or b"<html" not in raw[:10_000].lower():
            return access, {**filing, "status": "unrecognized-original-html"}
        if not path.exists():
            path.write_bytes(compressed)
        pin = STATEMENTS["ARCHIVE"](compressed, path)
        return access, {**filing, "status": "archived", "html": pin, "htmlSha256": STATEMENTS["DIGEST"](raw)}

    with ThreadPoolExecutor(max_workers=5) as pool:
        results = {}
        for accession, source in pool.map(fetch, sorted(selected.items())):
            results[accession] = source
            if len(results) % 50 == 0:
                print(f"Read {len(results)}/{len(selected)} original annual sources.", flush=True)
        return results


def replay_documents(selection, archive):
    if set(archive) != set(selection):
        raise ValueError("The archive has different annual accessions from the frozen formation")
    for accession, entry in archive.items():
        if any(entry[key] != value for key, value in selection[accession].items()):
            raise ValueError(f"The replay archive changed issuer or decision-time acceptance: {accession}")
        if "catalog" in entry:
            catalog = STATEMENTS["read_archive"](entry["catalog"])
            records = catalog.get("filings", {}).get("recent", catalog)
            index = records["accessionNumber"].index(accession)
            document = records["primaryDocument"][index]
            if (entry["source"] != f"{SOURCE_URL}/{int(entry['cik'])}/{accession.replace('-', '')}/{document}"
                    or entry["form"] != records["form"][index] or entry["reportPeriod"] != records["reportDate"][index]
                    or entry["catalogAcceptedAt"] != records["acceptanceDateTime"][index]):
                raise ValueError("The archived catalog differs from the one used to select the original")
            verify_acceptance(entry, entry["catalogAcceptedAt"])
        if "html" in entry:
            raw = STATEMENTS["read_archive"](entry["html"], decode=False)
            if STATEMENTS["DIGEST"](raw) != entry["htmlSha256"]:
                raise ValueError("Archived operating report differs from the original HTML")


def replay(args):
    selected, input_sha = frozen_inputs()
    if args.source_receipt:
        receipt = json.loads(args.source_receipt.read_bytes())
        if receipt["formationInputsSha256"] != input_sha:
            raise ValueError("Statement archive refers to another formation input freeze")
        records = STATEMENTS["read_archive"](receipt["documents"])
    else:
        locations = source_locators(selected, args.catalog_dir)
        records = capture(selected, locations, args.directory, args.download)
    replay_documents(selected, records)
    return {"schemaVersion": 1, "mode": "operating-original-annual-report-archive", "formationInputsSha256": input_sha,
            "policy": "Archive the precise original 10-K or amendment used in each frozen annual context. "
                      "Resolve the exhibit from its archived SEC catalog and verify issuer, accession and acceptance.",
            "originalAnnualAccessions": len(selected), "archivedOriginals": sum("html" in entry for entry in records.values()),
            "acquisitionFailures": [{"accession": key, "status": val["status"], "httpStatus": val.get("httpStatus")}
                                    for key, val in records.items() if "html" not in val],
            "documents": STATEMENTS["archive_json"](records)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--catalog-dir", type=Path, action="append", default=[])
    parser.add_argument("--directory", type=Path, default=Path(".valuation-backtest/operating-cash/original-annuals"))
    parser.add_argument("--source-receipt", type=Path)
    parser.add_argument("--download", action="store_true")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    result = replay(args)
    with args.output.open("x") as handle:
        json.dump(result, handle, indent=2)
        handle.write("\n")
    print(f"Archived {result['archivedOriginals']}/{result['originalAnnualAccessions']} original operating annual filings.")
