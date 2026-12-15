"""Screen the latest available original annual filings for sustaining-investment leads."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import errno
import gzip
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
from threading import Lock
import time


STORE = Path(".valuation-backtest/snapshots/objects")
VISIBLE_TEXT = Path(__file__).with_name("read-valuation-bank-eps-notes.py")
BLOCKS = runpy.run_path(VISIBLE_TEXT)["visible_blocks"]
SEC_FILING = re.compile(r"https://www\.sec\.gov/Archives/edgar/data/([1-9]\d*)/(\d{18})/([A-Za-z0-9_.%-]+\.html?)", re.I)
DISCLOSURES = {
    "sustaining-or-maintenance-capital": re.compile(
        r"\b(?:sustaining|maintenance|stay[- ]in[- ]business|base[- ]maintenance) (?:and growth )?"
        r"capital(?: expenditures| investments?| spending)?\b|"
        r"\bcapital (?:required |needed )?to (?:sustain|maintain) (?:production|operations|assets)\b", re.I),
    "production-maintenance": re.compile(
        r"\b(?:sustain|maintain|hold|replace)(?:ed|ing|s)?\b.{0,42}\b(?:production|volumes?|declines?)\b", re.I),
    "refining-turnarounds": re.compile(
        r"\b(?:turnaround|catalyst)(?:s| and catalyst)? (?:maintenance |capital )?(?:costs?|expenditures|spending)\b|"
        r"\b(?:costs?|expenditures|spending) (?:of|for|on) (?:planned |refinery |major )?turnarounds\b", re.I),
}
CAPITAL_WORD = re.compile(r"\b(capital|investments?|expenditures|spending|cash outflows?)\b", re.I)
MONEY_MARKER = re.compile(r"(?:\$\s*\(?\d|\b(?:USD|C\$)\s*\(?\d|\b\d[\d., ]* (?:million|billion)\b)", re.I)
TEMPORAL_MARKERS = {
    "prospective": re.compile(r"\b(?:anticipat\w+|expect\w+|forecast\w*|budget\w*|projected|plans? to|guidance|will (?:be|spend|invest|require))\b", re.I),
    "retrospective": re.compile(r"\b(?:incurred|paid|spent|included|totaled|invested|cash flows|actual)\b", re.I),
}


def checksum(body):
    return sha256(body).hexdigest()


def archive(body, source=None):
    digest = checksum(body)
    target = STORE / digest
    try:
        if source is None:
            with target.open("xb") as output:
                output.write(body)
        else:
            os.link(source, target)
    except FileExistsError:
        if checksum(target.read_bytes()) != digest:
            raise ValueError(f"Corrupt archive object {digest}")
    return {"sha256": digest, "bytes": len(body)}


def load_targets(receipt):
    data = receipt.read_bytes()
    record = json.loads(data)
    ref = record["detail"]
    body = (STORE / ref["sha256"]).read_bytes()
    if ref["sha256"] != checksum(body) or ref["bytes"] != len(body) or record["mode"] != "freeze":
        raise ValueError("Invalid original annual filing freeze")
    targets = {}
    formations = []
    for formation in json.loads(gzip.decompress(body)):
        cutoff = datetime.fromisoformat(formation["decisionAt"].replace("Z", "+00:00"))
        positions = []
        for history in formation["histories"]:
            if not history["freshLatestAnnual"]:
                continue
            issuer = history["issuer"]
            filing = history["annuals"][-1]["filing"]
            accession = filing["accession"]
            if (filing["form"] != "10-K" or filing["filed"] >= str(cutoff.date())
                    or datetime.fromisoformat(filing["acceptedAt"].replace("Z", "+00:00")) >= cutoff):
                raise ValueError(f"Unavailable or wrong filing at formation: {accession}")
            found = SEC_FILING.fullmatch(filing["source"])
            if (found and (found[1].zfill(10) != issuer["cik"] or found[2] != accession.replace("-", ""))):
                raise ValueError(f"Filing URL disagrees with the frozen issuer or accession: {filing['source']}")
            row = {"cik": issuer["cik"], **filing}
            if targets.setdefault(accession, row) != row:
                raise ValueError(f"Inconsistent replay filing: {accession}")
            positions.append({"cik": issuer["cik"], "sic": issuer["sic"], "accession": accession})
        formations.append({"decisionAt": formation["decisionAt"], "targets": positions})
    return checksum(data), targets, formations


def excerpts(raw):
    blocks = BLOCKS(raw)
    if not blocks or not re.search(r"10\s*[-–\u2014]?\s*K\b", " ".join(blocks[:90]), re.I):
        raise ValueError("Source does not identify an annual report on Form 10-K")
    results = []
    for index, block in enumerate(blocks):
        if len(block) < 8:
            continue
        context = " ".join(blocks[max(index - 2, 0):index + 5])
        for kind, pattern in DISCLOSURES.items():
            match = pattern.search(block)
            if not match or (kind == "production-maintenance" and not CAPITAL_WORD.search(block)):
                continue
            marker_excerpt = block[max(0, match.start() - 85):match.end() + 140]
            results.append({"kind": kind, "block": index + 1, "excerpt": marker_excerpt,
                            "hasMoneyInNearbyText": bool(MONEY_MARKER.search(context)),
                            "wordingMarkers": [label for label, markers in TEMPORAL_MARKERS.items() if markers.search(block)]})
    return results


def collect(targets, cache, allow_download, max_cache_mib):
    cache.mkdir(parents=True, exist_ok=True)
    agent = os.environ.get("SEC_USER_AGENT") or "AmberStocks research@amberstocks.com"
    pace = Lock()
    disk = Lock()
    available = max_cache_mib * 1024 * 1024 - sum(path.stat().st_size for path in cache.glob("*.html.gz"))
    next_call = 0

    def inspect(entry):
        nonlocal next_call, available
        accession, filing = entry
        path = cache / (accession + ".html.gz")
        if path.exists():
            compressed = path.read_bytes()
            raw = gzip.decompress(compressed)
        elif not SEC_FILING.fullmatch(filing["source"]) or filing["source"].endswith("-index.htm"):
            return accession, {**filing, "status": "missing-primary-html"}
        elif not allow_download:
            return accession, {**filing, "status": "source-not-cached"}
        else:
            with pace:
                time.sleep(max(0, next_call - time.monotonic()))
                next_call = time.monotonic() + 0.28
            request = subprocess.run(["curl", "-fsSL", "--compressed", "--max-time", "30", "-A", agent,
                                      filing["source"]], capture_output=True, check=False)
            if request.returncode:
                error = re.search(rb"returned error: (\d{3})", request.stderr)
                return accession, {**filing, "status": "source-request-failed",
                                   "httpStatus": int(error[1]) if error else None, "curlExit": request.returncode}
            raw = request.stdout
            compressed = gzip.compress(raw, mtime=0)
        try:
            found = excerpts(raw)
        except ValueError as error:
            return accession, {**filing, "status": "unrecognized-primary-html", "reason": str(error)}
        ref = None
        with disk:
            if path.exists():
                ref = archive(compressed, path)
            elif available >= len(compressed):
                scratch = path.with_suffix(".part")
                try:
                    with scratch.open("xb") as output:
                        output.write(compressed)
                    ref = archive(compressed, scratch)
                    scratch.replace(path)
                    available -= len(compressed)
                except OSError as error:
                    if error.errno != errno.ENOSPC:
                        raise
                    available = 0
                finally:
                    scratch.unlink(missing_ok=True)
        return accession, {**filing, "status": "examined", "htmlSha256": checksum(raw), "html": ref, "hits": found}

    with ThreadPoolExecutor(5) as pool:
        results = {}
        for accession, result in pool.map(inspect, sorted(targets.items())):
            results[accession] = result
            if len(results) % 30 == 0:
                print(f"Screened {len(results)}/{len(targets)} latest original annual filing targets.", flush=True)
    return results


def summarize(targets, formations, results, input_hash):
    phases = []
    for formation in formations:
        rows = formation["targets"]
        examined = [results[row["accession"]] for row in rows if results[row["accession"]]["status"] == "examined"]
        phases.append({"decisionAt": formation["decisionAt"], "targetIssuers": len(rows), "examinedIssuers": len(examined),
                       "filingsWithLead": {kind: sum(any(hit["kind"] == kind for hit in row["hits"]) for row in examined)
                                           for kind in DISCLOSURES}})
    detail = archive(gzip.compress(json.dumps(results, separators=(",", ":")).encode(), mtime=0))
    statuses = sorted({result["status"] for result in results.values()})
    return {"schemaVersion": 1, "mode": "cyclical-annual-sustaining-investment-note-screen",
            "formationFreezeSha256": input_hash,
            "sourceCodeSha256": {path.name: checksum(path.read_bytes()) for path in (Path(__file__), VISIBLE_TEXT)},
            "scope": "The latest original annual filing at each decision. Hits require review of period, capital category, operating scope and whether amounts were spent or planned.",
            "uniqueOriginalFilings": len(targets), "statusCounts": {status: sum(row["status"] == status for row in results.values())
                                                                     for status in statuses},
            "originalHtmlArchived": sum(bool(row.get("html")) for row in results.values()),
            "filingsWithLead": {kind: sum(any(hit["kind"] == kind for hit in row.get("hits", [])) for row in results.values())
                                for kind in DISCLOSURES},
            "formations": phases, "detail": detail}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("freeze", type=Path)
    parser.add_argument("cache", type=Path)
    parser.add_argument("receipt", type=Path)
    parser.add_argument("--download", action="store_true")
    parser.add_argument("--max-cache-mib", type=int, default=82)
    args = parser.parse_args()
    if args.receipt.exists():
        parser.error("Provide a new output receipt path")
    input_hash, targets, formations = load_targets(args.freeze)
    results = collect(targets, args.cache, args.download, args.max_cache_mib)
    with args.receipt.open("x") as output:
        json.dump(summarize(targets, formations, results, input_hash), output, indent=2)
        output.write("\n")


if __name__ == "__main__":
    main()
