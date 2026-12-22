"""Capture SEC calculations for missing operating income or competing revenue measures."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import gzip
import hashlib
from http.client import HTTPException
import json
from pathlib import Path
import re
import runpy
import zlib
from urllib.error import HTTPError, URLError
from xml.etree import ElementTree as XML

SCRIPTS = Path(__file__).resolve().parent
PUBLIC = runpy.run_path(str(SCRIPTS / "valuation-research-company-public-packet.py"))
CURRENT = runpy.run_path(str(SCRIPTS / "valuation-research-current-stock-screen.py"))
competing_revenue_facts = runpy.run_path(str(SCRIPTS / "valuation-consolidated-revenue.py"))["competing_revenue_facts"]


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


XLINK = "{http://www.w3.org/1999/xlink}"
LINK = "{http://www.xbrl.org/2003/linkbase}"
XSD = "{http://www.w3.org/2001/XMLSchema}"


def embedded_calculation(schema):
    if schema.tag != XSD + "schema":
        return None
    blocks = [block for block in schema.findall(f"{XSD}annotation/{XSD}appinfo/{LINK}linkbase")
              if block.find(LINK + "calculationLink") is not None]
    return blocks[0] if len(blocks) == 1 else None


def linked_calculation(instance, folder, fetch):
    """Follow the filing's own schema when its HTML basename does not locate the calculation."""
    names = {ref.get(XLINK + "href", "") for ref in XML.fromstring(instance).findall(LINK + "schemaRef")}
    if len(names) != 1:
        return None
    schema_name, = names
    if not re.fullmatch(r"[A-Za-z0-9_-][A-Za-z0-9_.-]*\.xsd", schema_name, re.I):
        return None
    schema_url = folder + schema_name
    raw = fetch(schema_url)
    if raw is None:
        return None
    schema = XML.fromstring(raw)
    if schema.tag != XSD + "schema":
        return None
    refs = {ref.get(XLINK + "href", "") for ref in schema.findall(f"{XSD}annotation/{XSD}appinfo/{LINK}linkbaseRef")
            if ref.get(XLINK + "role") == "http://www.xbrl.org/2003/role/calculationLinkbaseRef"}
    if embedded_calculation(schema) is not None and not refs:
        return schema_url, raw
    if len(refs) == 1 and embedded_calculation(schema) is None:
        name, = refs
        if re.fullmatch(r"[A-Za-z0-9_-][A-Za-z0-9_.-]*\.xml", name, re.I):
            raw = fetch(folder + name)
            if raw is not None and XML.fromstring(raw).tag == LINK + "linkbase":
                return folder + name, raw
    return None


def matching_cover(public, files, cik, accession, url):
    name = f"covers/{cik}.xml.gz"
    receipt = files.get(name)
    if not receipt or receipt.get("url") != url or receipt.get("accession") != accession or not receipt.get("sha256"):
        return None
    try:
        compressed = (public / name).read_bytes()
        raw = gzip.decompress(compressed)
    except (OSError, EOFError, zlib.error):
        return None
    if digest(raw) == receipt["sha256"]:
        return raw, compressed


def fetch_calculation_xml(sources, url):
    """Classify optional filing documents after the public client's retries."""
    try:
        return sources.get_bytes(url, True, accept="application/xml"), None
    except HTTPError as error:
        if error.code in (404, 410):
            return None, "filing-document-missing"
        if error.code in (429, 500, 502, 503, 504):
            return None, f"http-{error.code}"
        raise
    except (URLError, TimeoutError, HTTPException, ConnectionError) as error:
        return None, type(error).__name__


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
        periods, shares, net, _ = CURRENT["filing_inputs"](tree, filing, universe["formation"])
        if periods is None or not shares or (net is not None and net > 0 and periods["current"]["operatingIncome"] > 0
                               and competing_revenue_facts(tree, filing, periods, CURRENT["REVENUE"])):
            candidates.append((row, filing))

    def capture(candidate):
        row, filing = candidate
        cik = row["cik"]
        document = filing["document"]
        if not re.fullmatch(r"[A-Za-z0-9_.-]+\.html?", document) or not re.fullmatch(r"\d{10}-\d{2}-\d{6}", filing["accession"]):
            return []
        entries = []
        folder = f"https://www.sec.gov/Archives/edgar/data/{int(cik)}/{filing['accession'].replace('-', '')}/"
        instance = None

        def fetch(url):
            raw, reason = fetch_calculation_xml(sources, url)
            if reason and reason != "filing-document-missing":
                failures.append({"url": url, "unavailable": reason})
            return raw

        for kind, suffix in (("calculation-instances", "_htm.xml"), ("calculations", "_cal.xml")):
            failures = []
            name = f"{kind}/{cik}.xml.gz"
            entry = manifest["files"].get(name)
            if entry and entry.get("sha256") and entry.get("accession") == filing["accession"] and (public / name).is_file():
                raw = gzip.decompress((public / name).read_bytes())
                if digest(raw) == entry["sha256"]:
                    if kind == "calculation-instances":
                        instance = raw
                    continue
            filename = re.sub(r"\.html?$", suffix, document, flags=re.IGNORECASE)
            url = folder + filename
            # The cover capture can already contain this exact filing instance.
            cover = matching_cover(public, manifest["files"], cik, filing["accession"], url) if kind == "calculation-instances" else None
            raw, compressed = cover if cover is not None else (fetch(url), None)
            if raw is None and kind == "calculations" and instance:
                alternate = linked_calculation(instance, folder, fetch)
                if alternate:
                    url, raw = alternate
            if raw is None:
                receipt = {"url": url, "accession": filing["accession"], "unavailable": "filing-document-missing"}
                if failures:
                    receipt.update(failures[-1])
                entries.append((name, receipt))
                continue
            if kind == "calculation-instances":
                instance = raw
            (public / kind).mkdir(exist_ok=True)
            (public / name).write_bytes(compressed if compressed is not None else gzip.compress(raw, mtime=0))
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
        if kind == "calculations" and entry["url"].lower().endswith(".xsd"):
            block = embedded_calculation(XML.fromstring(raw))
            if block is None:
                raise ValueError(f"Missing embedded calculation in the captured schema for {row['ticker']}.")
            raw = XML.tostring(block)
        records.append((raw, {"url": entry["url"], "sha256": entry["sha256"], "accession": entry["accession"]}))
    return records[0][0], records[1][0], {"calculation": records[0][1], "instance": records[1][1]}


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("packet", type=Path)
    args = parser.parse_args()
    print(f"Captured calculation evidence for {capture_calculations(args.packet)} issuers.")
