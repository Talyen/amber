"""Capture public SEC interim submissions used to verify untagged income statements."""
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime
import gzip
import hashlib
import json
from http.client import HTTPException
from pathlib import Path
from urllib.error import HTTPError, URLError
import re
import runpy
from lxml import html

CURRENT = runpy.run_path(str(Path(__file__).with_name("valuation-research-current-stock-screen.py")))
PUBLIC = runpy.run_path(str(Path(__file__).with_name("valuation-research-company-public-packet.py")))
REPORT = re.compile(r"[-_]fsx\d{8}x6k\.htm|quarterlyfilings|(?:quarter|interim|half.year|full.year|financial|9m|q[1-4])\s*(?:financial\s*)?(?:results|report)|earnings release", re.I)
DOCUMENT = re.compile(rb"<DOCUMENT>(.*?)</DOCUMENT>", re.S | re.I)
FILENAME = re.compile(rb"<FILENAME>([^\r\n]+)")
CONTENT = re.compile(rb"<TEXT>(.*?)</TEXT>", re.S | re.I)


def candidates(catalog, cutoff, formation):
    recent = catalog["filings"]["recent"]
    end = date.fromisoformat(formation)
    foreign = False
    rows = []
    for i, form in enumerate(recent["form"]):
        accepted = recent["acceptanceDateTime"][i]
        if not accepted or datetime.fromisoformat(accepted.replace("Z", "+00:00")) >= cutoff:
            continue
        if form in ("20-F", "40-F"):
            foreign = True
        if form != "6-K" or not 0 <= (end - date.fromisoformat(recent["filingDate"][i])).days <= 125:
            continue
        name = recent["primaryDocument"][i]
        desc = recent["primaryDocDescription"][i].strip()
        periodic = bool(REPORT.search(name + " " + desc))
        generic = desc.upper() in ("", "6-K", "FORM 6-K", "REPORT OF FOREIGN PRIVATE ISSUER")
        if periodic or generic:
            rows.append((periodic, {"accession": recent["accessionNumber"][i], "acceptedAt": accepted, "form": form,
                                    "filed": recent["filingDate"][i], "periodEnd": recent["reportDate"][i],
                                    "document": name}))
    if not foreign:
        return []
    rows.sort(key=lambda pair: pair[1]["acceptedAt"], reverse=True)
    # Many issuers also use 6-K for voting rights, board changes and other notices.
    generic = [f for explicit, f in rows if not explicit][:4]
    return [f for explicit, f in rows if explicit or f in generic]


def capture(packet):
    public = packet / "public"
    path = public / "capture.json"
    manifest = json.loads(path.read_bytes())
    universe = json.loads((packet / "universe.json").read_bytes())
    source = PUBLIC["PublicSources"]()
    cutoff = datetime.fromisoformat(universe["cutoffUtc"])
    jobs = []
    filings = []
    for row in json.loads((packet / "roster.json").read_bytes()):
        cik = row["cik"]
        name = f"catalogs/{cik}.json.gz"
        raw = gzip.decompress((public / name).read_bytes())
        if hashlib.sha256(raw).hexdigest() != manifest["files"][name]["sha256"]:
            raise ValueError("Issuer catalog digest mismatch")
        catalog = json.loads(raw)
        domestic = CURRENT["filing_catalog"](catalog, cutoff)
        if domestic and (date.fromisoformat(universe["formation"]) - date.fromisoformat(domestic["periodEnd"])).days <= 125:
            continue
        selected = candidates(catalog, cutoff, universe["formation"])
        if selected:
            filings.append((catalog, selected, row))
    routes = CURRENT["EARLIER"]["route_companies"]([{"sic": int(c.get("sic") or 0)} for c, _, _ in filings]) if filings else []
    for (catalog, selected, row), route in zip(filings, routes, strict=True):
        if route["route"] != "operating":
            continue
        cik = row["cik"]
        sizes = dict(zip(catalog["filings"]["recent"]["accessionNumber"], catalog["filings"]["recent"]["size"], strict=True))
        for filing in selected:
            acc = filing["accession"]
            if not re.fullmatch(r"\d{10}-\d{2}-\d{6}", acc):
                raise ValueError("Invalid SEC accession")
            jobs.append((f"interim/{acc}.txt.gz", f"https://www.sec.gov/Archives/edgar/data/{int(cik)}/{acc.replace('-', '')}/{acc}.txt", sizes[acc]))
    (public / "interim").mkdir(exist_ok=True)

    def download(job):
        name, url, size = job
        entry = manifest["files"].get(name)
        if entry and entry.get("url") == url and (public / name).is_file():
            if hashlib.sha256(gzip.decompress((public / name).read_bytes())).hexdigest() == entry["sha256"]:
                return name, entry
        # Store the SEC text of the filing and exhibits; heavy image attachments do not enter the forecast.
        raw = None
        if size <= 5_000_000:
            try:
                raw = source.get_bytes(url, True, accept="text/plain")
            except HTTPError as error:
                if error.code not in (429, 500, 502, 503, 504):
                    raise
            except (URLError, TimeoutError, HTTPException, ConnectionError):
                pass
        if raw is None:
            # The accession index serves the original filing and exhibits even when the bulk text times out.
            index_url = url[:-4] + "-index.htm"
            index = html.fromstring(source.get_bytes(index_url, True, accept="text/html"))
            pieces = []
            for tr in index.xpath('//table[@summary="Document Format Files"]//tr'):
                cells = tr.xpath("./td")
                if len(cells) < 4 or not re.fullmatch(r"6-K|EX-(?:99|13)(?:\.\d+)?", cells[3].text_content().strip(), re.I):
                    continue
                links = cells[2].xpath(".//a")
                if not links:
                    continue
                filename = links[0].text_content().strip()
                if not re.fullmatch(r"[\w.-]+\.html?", filename, re.I):
                    continue
                body = source.get_bytes(url.rsplit("/", 1)[0] + "/" + filename, True, accept="text/html")
                pieces.append(b"<DOCUMENT>\n<FILENAME>" + filename.encode("ascii") + b"\n<TEXT>" + body + b"</TEXT>\n</DOCUMENT>")
            if not pieces:
                raise ValueError(f"No HTML filing in {index_url}")
            raw = b"<SEC-DOCUMENT>\n" + b"\n".join(pieces)

        if b"<SEC-DOCUMENT>" not in raw[:200] or b"<DOCUMENT>" not in raw:
            raise ValueError(f"Invalid SEC submission at {url}")
        (public / name).write_bytes(gzip.compress(raw, compresslevel=3, mtime=0))
        return name, {"url": url, "sha256": hashlib.sha256(raw).hexdigest()}

    with ThreadPoolExecutor(max_workers=4) as pool:
        captured = dict(pool.map(download, jobs))
    manifest = json.loads(path.read_bytes())
    manifest["files"].update(captured)
    path.write_text(json.dumps(manifest, indent=2) + "\n")
    print(f"Captured {len(jobs)} interim submissions.")


def exhibits(packet, manifest, row, cutoff_at, formation, catalog=None):
    if catalog is None:
        catalog_path = packet / "public" / f"catalogs/{row['cik']}.json.gz"
        catalog = json.loads(gzip.decompress(catalog_path.read_bytes()))
    for filing in candidates(catalog, cutoff_at, formation):
        acc = filing["accession"]
        name = f"interim/{acc}.txt.gz"
        entry = manifest["files"].get(name)
        if not entry:
            continue
        raw = gzip.decompress((packet / "public" / name).read_bytes())
        if hashlib.sha256(raw).hexdigest() != entry["sha256"]:
            raise ValueError(f"Changed interim submission: {acc}")
        documents = {}
        for doc in DOCUMENT.finditer(raw):
            start, end = doc.span(1)
            filename = FILENAME.search(raw, start, end)
            if not filename or not re.fullmatch(rb"[\w.-]+\.html?", filename[1], re.I):
                continue
            content = CONTENT.search(raw, start, end)
            if content:
                documents[filename[1].decode("ascii")] = content[1]
        yield filing, documents


if __name__ == "__main__":
    import sys
    capture(Path(sys.argv[1]))
