"""Capture and verify SEC cover pages for issuers with multiple listed securities."""
import argparse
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
from xml.etree.ElementTree import ParseError

SCRIPTS = Path(__file__).resolve().parent
verify_share_cover = runpy.run_path(str(SCRIPTS / "valuation_research_share_cover.py"))["verify_share_cover"]
PUBLIC = runpy.run_path(str(SCRIPTS / "valuation-research-company-public-packet.py"))
CURRENT = runpy.run_path(str(SCRIPTS / "valuation-research-current-stock-screen.py"))


def capture_covers(packet):
    packet = Path(packet)
    public = packet / "public"
    universe = json.loads((packet / "universe.json").read_text())
    cutoff = datetime.fromisoformat(universe["cutoffUtc"])
    manifest_file = public / "capture.json"
    manifest = json.loads(manifest_file.read_text())
    roster = json.loads((packet / "roster.json").read_text())
    sources = PUBLIC["PublicSources"]()
    (public / "covers").mkdir(exist_ok=True)

    def capture(row):
        cik = row["cik"]
        name = f"covers/{cik}.xml.gz"
        entry = manifest["files"].get(f"catalogs/{cik}.json.gz")
        if not entry or "sha256" not in entry:
            return name, {"unavailable": "catalog-unavailable"}
        catalog_bytes = gzip.decompress((public / "catalogs" / f"{cik}.json.gz").read_bytes())
        if hashlib.sha256(catalog_bytes).hexdigest() != entry["sha256"]:
            raise ValueError(f"The catalog for {cik} changed.")
        filing = CURRENT["filing_catalog"](json.loads(catalog_bytes), cutoff)
        if not filing:
            return name, {"unavailable": "filing-unavailable"}
        document = filing["document"]
        if not re.fullmatch(r"[A-Za-z0-9_.-]+\.html?", document) or not re.fullmatch(r"\d{10}-\d{2}-\d{6}", filing["accession"]):
            return name, {"unavailable": "unsupported-filing-name"}
        filename = re.sub(r"\.html?$", "_htm.xml", document, flags=re.IGNORECASE)
        url = f"https://www.sec.gov/Archives/edgar/data/{int(cik)}/{filing['accession'].replace('-', '')}/{filename}"
        try:
            raw = sources.get_bytes(url, True, accept="application/xml")
        except HTTPError as error:
            return name, {"url": url, "unavailable": f"http-{error.code}"}
        except (URLError, TimeoutError, HTTPException, ConnectionError, ValueError):
            return name, {"url": url, "unavailable": "download-failed"}
        (public / name).write_bytes(gzip.compress(raw, mtime=0))
        return name, {"url": url, "sha256": hashlib.sha256(raw).hexdigest(), "accession": filing["accession"]}

    candidates = [row for row in roster if row.get("listedClassCount", 1) > 1]
    with ThreadPoolExecutor(max_workers=4) as pool:
        for name, receipt in pool.map(capture, candidates):
            manifest["files"][name] = receipt
    manifest_file.write_text(json.dumps(manifest, indent=2) + "\n")
    return len(candidates)


def verified_cover(packet, manifest, row, filing):
    name = f"covers/{row['cik']}.xml.gz"
    entry = manifest["files"].get(name)
    if not entry or entry.get("unavailable") or entry.get("accession") != filing["accession"]:
        return None
    raw = gzip.decompress((Path(packet) / "public" / name).read_bytes())
    if hashlib.sha256(raw).hexdigest() != entry.get("sha256"):
        raise ValueError(f"The SEC cover for {row['ticker']} changed.")
    exchange = "NASDAQ" if row["exchange"] == "Nasdaq" else row["exchange"]
    try:
        status, _, _, _, _ = verify_share_cover(
            raw, row["cik"], filing["periodEnd"], filing["acceptedAt"], row["ticker"], exchange,
            exact_date=True, allow_ancillary_debt=True, require_direct_shares=True,
        )
    except ParseError:
        return None
    if status != "verified-single-class-cover":
        return None
    return {"url": entry["url"], "sha256": entry["sha256"], "accession": filing["accession"]}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("packet", type=Path)
    args = parser.parse_args()
    print(f"Captured cover evidence for {capture_covers(args.packet)} issuers.")
