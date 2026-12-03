"""Capture SEC calculation linkbases for filings missing comparable operating income."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import gzip
import hashlib
import json
from pathlib import Path
import re
import runpy
from urllib.error import HTTPError, URLError
from http.client import HTTPException

SCRIPTS = Path(__file__).resolve().parent
PUBLIC = runpy.run_path(str(SCRIPTS / "valuation-research-company-public-packet.py"))
CURRENT = runpy.run_path(str(SCRIPTS / "valuation-research-current-stock-screen.py"))


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def capture_calculations(packet):
    packet = Path(packet)
    public = packet / "public"
    universe = json.loads((packet / "universe.json").read_text())
    cutoff = datetime.fromisoformat(universe["cutoffUtc"])
    manifest_file = public / "capture.json"
    manifest = json.loads(manifest_file.read_text())
    roster = json.loads((packet / "roster.json").read_text())
    sources = PUBLIC["PublicSources"]()
    (public / "calculations").mkdir(exist_ok=True)
    candidates = []
    for row in roster:
        cik = row["cik"]
        docs = []
        for kind in ("catalogs", "facts"):
            name = f"{kind}/{cik}.json.gz"
            entry = manifest["files"].get(name)
            if not entry or "sha256" not in entry:
                break
            raw = gzip.decompress((public / name).read_bytes())
            if digest(raw) != entry["sha256"]:
                raise ValueError(f"The {kind} source for {row['ticker']} changed.")
            docs.append(json.loads(raw))
        if len(docs) != 2:
            continue
        filing = CURRENT["filing_catalog"](docs[0], cutoff)
        if not filing:
            continue
        tree = docs[1]["facts"].get("us-gaap", {})
        periods, _, _, _ = CURRENT["filing_inputs"](tree, filing, universe["formation"])
        if periods is None:
            candidates.append((row, filing))

    def capture(candidate):
        row, filing = candidate
        cik = row["cik"]
        document = filing["document"]
        if not re.fullmatch(r"[A-Za-z0-9_.-]+\.html?", document) or not re.fullmatch(r"\d{10}-\d{2}-\d{6}", filing["accession"]):
            return []
        entries = []
        for kind, suffix in (("calculations", "_cal.xml"), ("calculation-instances", "_htm.xml")):
            name = f"{kind}/{cik}.xml.gz"
            entry = manifest["files"].get(name)
            if entry and entry.get("sha256") and entry.get("accession") == filing["accession"] and (public / name).is_file():
                raw = gzip.decompress((public / name).read_bytes())
                if digest(raw) == entry["sha256"]:
                    continue
            filename = re.sub(r"\.html?$", suffix, document, flags=re.IGNORECASE)
            url = f"https://www.sec.gov/Archives/edgar/data/{int(cik)}/{filing['accession'].replace('-', '')}/{filename}"
            try:
                raw = sources.get_bytes(url, True, accept="application/xml")
            except HTTPError as error:
                entries.append((name, {"url": url, "accession": filing["accession"], "unavailable": f"http-{error.code}"}))
                continue
            except (URLError, TimeoutError, HTTPException, ConnectionError, ValueError):
                entries.append((name, {"url": url, "accession": filing["accession"], "unavailable": "download-failed"}))
                continue
            (public / kind).mkdir(exist_ok=True)
            (public / name).write_bytes(gzip.compress(raw, mtime=0))
            entries.append((name, {"url": url, "sha256": digest(raw), "accession": filing["accession"]}))
        return entries

    with ThreadPoolExecutor(max_workers=4) as pool:
        for entries in pool.map(capture, candidates):
            for name, receipt in entries:
                manifest["files"][name] = receipt
    manifest_file.write_text(json.dumps(manifest, indent=2) + "\n")
    return len(candidates)


def verified_calculation(packet, manifest, row, filing):
    records = []
    for kind in ("calculations", "calculation-instances"):
        name = f"{kind}/{row['cik']}.xml.gz"
        entry = manifest["files"].get(name)
        if not entry or entry.get("unavailable") or entry.get("accession") != filing["accession"]:
            return None, None, None
        raw = gzip.decompress((Path(packet) / "public" / name).read_bytes())
        if digest(raw) != entry.get("sha256"):
            raise ValueError(f"The SEC {kind} source for {row['ticker']} changed.")
        records.append((raw, {"url": entry["url"], "sha256": entry["sha256"], "accession": entry["accession"]}))
    return records[0][0], records[1][0], {"calculation": records[0][1], "instance": records[1][1]}


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("packet", type=Path)
    args = parser.parse_args()
    print(f"Captured calculation evidence for {capture_calculations(args.packet)} issuers.")
