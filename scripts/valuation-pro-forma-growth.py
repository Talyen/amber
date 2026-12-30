"""Capture pro forma revenue after a material acquisition and measure growth without the purchased sales."""

from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta
import gzip
import hashlib
import json
import math
from pathlib import Path
import re
import runpy
from xml.etree import ElementTree as XML

SCRIPTS = Path(__file__).resolve().parent
ACQUIRED = runpy.run_path(str(SCRIPTS / "valuation-acquired-growth.py"))
days_between = ACQUIRED["days_between"]
INSTANCE = "{http://www.xbrl.org/2003/instance}"
KINDS = {"BusinessAcquisitionsProFormaRevenue": "proForma",
         "BusinessCombinationProFormaInformationRevenueOfAcquireeSinceAcquisitionDateActual": "acquiree"}
FILINGS = 5


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def disclosed(raw, filing):
    """Read deal-level revenue, which the SEC company facts feed leaves out."""
    root = XML.fromstring(raw)
    contexts = {}
    for context in root.iter(INSTANCE + "context"):
        dates = {key: next((item.text.strip() for item in context.iter(INSTANCE + key)), None) for key in ("startDate", "endDate")}
        deal = "|".join(sorted(item.text.strip().split(":")[-1] for item in context.iter() if item.tag.endswith("explicitMember")))
        contexts[context.get("id")] = (dates["startDate"], dates["endDate"], deal)
    rows = []
    for item in root:
        kind = KINDS.get(item.tag.split("}")[-1])
        start, end, deal = contexts.get(item.get("contextRef"), (None, None, None))
        if kind and start and end and item.text and item.text.strip():
            rows.append({"kind": kind, "start": start, "end": end, "deal": deal, "value": float(item.text),
                         "filed": filing["filed"], "report": filing["periodEnd"], "accession": filing["accession"]})
    return rows


def pro_forma_growth(rows, periods):
    """Apply the registered measurement. Return None when the disclosure cannot support it."""
    current, prior = periods["current"], periods["prior"]
    span = lambda start, end: days_between(start, end) + 1
    opening = (date.fromisoformat(current["end"]) - timedelta(days=round(current["days"]) - 1)).isoformat()
    values, first, acquired = {}, {}, {}
    for row in sorted(rows, key=lambda item: item["filed"]):
        key = row["start"], row["end"], row["deal"]
        if row["kind"] == "proForma":
            values[key] = row["value"]
            first[row["deal"]] = min(first.get(row["deal"], row["report"]), row["report"])
        else:
            acquired[key] = row["value"]
    for (start, end, deal), value in list(values.items()):
        for (other_start, earlier, other), part in list(values.items()):
            if deal == other and start == other_start and earlier < end:
                opened = (date.fromisoformat(earlier) + timedelta(days=1)).isoformat()
                values.setdefault((opened, end, deal), value - part)

    def matching(period):
        found = {}
        for (start, end, deal), value in values.items():
            gap = abs(days_between(end, period["end"]))
            if gap <= 7 and abs(span(start, end) - period["days"]) <= 10:
                found[deal] = min(found.get(deal, (8, 0)), (gap, value))
        return {deal: value for deal, (_, value) in found.items()}

    before = {deal: value for deal, value in matching(prior).items() if value >= 0.98 * prior["revenue"]}
    if before:
        deal = max(before, key=before.get)
        now = matching(current).get(deal)
        basis = "proForma"
        if not now and days_between(opening, first[deal]) <= 7:
            now, basis = current["revenue"], "ownedThroughout"
        if now and now > 0:
            return {"logGrowth": math.log(now / before[deal]), "basis": basis, "deal": deal,
                    "currentRevenueUsd": now, "priorRevenueUsd": before[deal]}
    owned = {}
    for (start, end, deal), value in acquired.items():
        if abs(days_between(end, current["end"])) <= 7 and days_between(opening, start) >= -7 and value > 0:
            owned[deal] = max(owned.get(deal, 0), value)
    remaining = current["revenue"] - sum(owned.values())
    if not owned or remaining <= 0:
        return None
    return {"logGrowth": math.log(remaining / current["days"] / (prior["revenue"] / prior["days"])), "basis": "acquireeRevenue",
            "deal": "|".join(sorted(owned)), "currentRevenueUsd": remaining, "priorRevenueUsd": prior["revenue"]}


def recent_filings(catalog, cutoff):
    recent = catalog["filings"]["recent"]
    rows = [{"form": form, "accession": accession, "filed": filed, "periodEnd": period, "document": document}
            for form, accession, filed, period, document, accepted in zip(
                recent["form"], recent["accessionNumber"], recent["filingDate"], recent["reportDate"],
                recent["primaryDocument"], recent["acceptanceDateTime"], strict=True)
            if form in ("10-K", "10-Q") and accepted and datetime.fromisoformat(accepted.replace("Z", "+00:00")) < cutoff]
    return sorted(rows, key=lambda row: (row["filed"], row["accession"]), reverse=True)[:FILINGS]


def source_name(cik, filing):
    return f"acquisition-instances/{cik}-{filing['accession']}.xml.gz"


def capture_pro_forma(packet):
    """Save the recent filing instances of every company with a material acquisition."""
    calculations = runpy.run_path(str(SCRIPTS / "valuation-operating-calculations.py"))
    packet = Path(packet)
    public = packet / "public"
    manifest_file = public / "capture.json"
    manifest = json.loads(manifest_file.read_text())
    cutoff = datetime.fromisoformat(manifest["cutoffUtc"])
    sources = calculations["PUBLIC"]["PublicSources"]()
    jobs, companies = [], 0
    for cik in sorted({row["cik"] for row in json.loads((packet / "roster.json").read_text())}):
        documents = []
        for kind in ("catalogs", "facts"):
            name = f"{kind}/{cik}.json.gz"
            entry = manifest["files"].get(name)
            if not entry or "sha256" not in entry:
                break
            raw = gzip.decompress((public / name).read_bytes())
            if digest(raw) != entry["sha256"]:
                raise ValueError(f"Captured source changed: {name}.")
            documents.append(json.loads(raw))
        if len(documents) != 2:
            continue
        filing = calculations["CURRENT"]["filing_catalog"](documents[0], cutoff)
        if not filing:
            continue
        end = date.fromisoformat(filing["periodEnd"])
        before = end - timedelta(days=365)
        length = 365 if filing["form"].startswith("10-K") else 91
        periods = {"current": {"end": end.isoformat()},
                   "prior": {"start": (before - timedelta(days=length - 1)).isoformat(), "end": before.isoformat()}}
        if ACQUIRED["acquired_growth"](documents[1]["facts"].get("us-gaap", {}), periods, filing["filed"]):
            companies += 1
            jobs += [(cik, item) for item in recent_filings(documents[0], cutoff)]
    (public / "acquisition-instances").mkdir(exist_ok=True)

    def capture(job):
        cik, filing = job
        url = (f"https://www.sec.gov/Archives/edgar/data/{int(cik)}/{filing['accession'].replace('-', '')}/"
               + re.sub(r"\.html?$", "_htm.xml", filing["document"], flags=re.IGNORECASE))
        raw, reason = calculations["fetch_calculation_xml"](sources, url)
        receipt = {"url": url, "accession": filing["accession"]}
        if raw is None:
            return source_name(cik, filing), {**receipt, "unavailable": reason}
        (public / source_name(cik, filing)).write_bytes(gzip.compress(raw, mtime=0))
        return source_name(cik, filing), {**receipt, "sha256": digest(raw)}

    with ThreadPoolExecutor(max_workers=4) as pool:
        manifest["files"].update(pool.map(capture, jobs))
    manifest_file.write_text(json.dumps(manifest, indent=2) + "\n")
    return companies


def captured_growth(packet, manifest, cik, catalog, cutoff, periods, filing, previous=None):
    """Measure captured filings. Keep the last measurement of the same filing when a source is unreachable."""
    rows = []
    for item in recent_filings(catalog, cutoff):
        name = source_name(cik, item)
        entry = manifest["files"].get(name)
        if not entry or entry.get("unavailable"):
            if previous and previous["filing"]["accession"] == filing["accession"]:
                return previous.get("materialAcquisition", {}).get("proForma")
            return None
        raw = gzip.decompress((Path(packet) / "public" / name).read_bytes())
        if digest(raw) != entry["sha256"]:
            raise ValueError(f"Captured source changed: {name}.")
        rows += disclosed(raw, item)
    return pro_forma_growth(rows, periods)


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("packet", type=Path)
    print(f"Captured acquisition filings for {capture_pro_forma(parser.parse_args().packet)} issuers.")
