"""Freeze original XOP holdings and ALFRED regime inputs without reading payoffs."""

import csv
from datetime import date, datetime, timedelta
from decimal import Decimal
import gzip
import hashlib
from html import unescape
import io
import json
import math
from pathlib import Path
import re
import runpy
from statistics import median
import sys
import xml.etree.ElementTree as ET


RESEARCH = Path("research/valuation")
OBJECTS = Path(".valuation-backtest/snapshots/objects")
ROW_READER = Path(__file__).with_name("read-valuation-ivv-2014-roster.py")
SERIES = ("DCOILWTICO", "DHHNGSP", "DGASUSGULF", "DDFUELUSGULF")


def sha256(body):
    return hashlib.sha256(body).hexdigest()


def read_verified(path, digest):
    body = path.read_bytes()
    if sha256(body) != digest:
        raise ValueError(f"Source digest mismatch: {path}")
    return body


def preserve(body):
    digest = sha256(body)
    path = OBJECTS / digest
    try:
        with path.open("xb") as target:
            target.write(body)
    except FileExistsError:
        read_verified(path, digest)
    return {"sha256": digest, "bytes": len(body)}


def read_legacy(body, period):
    methods = runpy.run_path(ROW_READER)
    table = methods["Rows"]()
    dollars = methods["whole_dollars"]
    headings = list(re.finditer(
        r">\s*(SPDR[^<]{0,120} ETF)\s*<(?:(?!<TABLE).){0,450}SCHEDULE OF INVESTMENTS",
        body.decode(), re.IGNORECASE | re.DOTALL,
    ))
    index = next(i for i, heading in enumerate(headings) if "EXPLORATION" in heading[1].upper())
    opening = headings[index]
    closing = next(heading for heading in headings[index + 1:] if heading[1] != opening[1])
    section = body.decode()[opening.start():closing.start()]
    title = unescape(re.sub(r"<[^>]+>", " ", re.split(r"<table\b", section, maxsplit=1, flags=re.I)[0]))
    if f"{period:%B} {period.day}, {period.year}" not in " ".join(title.split()):
        raise ValueError(f"Wrong XOP schedule date for {period}")
    table.feed(section)
    rows = [row for row in table.rows if row]
    first = next(i for i, row in enumerate(rows) if row[0].startswith("COMMON STOCKS —"))
    last = next(i for i, row in enumerate(rows) if row[0].startswith("TOTAL COMMON STOCKS"))
    holdings = []
    industry = None
    subtotal = 0
    for cells in rows[first + 1:last]:
        label = cells[0]
        if len(cells) == 1 and " — " in label and industry is None:
            industry, _ = label.split(" — ", 1)
            subtotal = 0
        elif len(cells) == 1 and industry and dollars(label) == subtotal:
            industry = None
        elif len(cells) == 3 and industry:
            shares, value = map(dollars, cells[1:])
            if not shares or not value:
                raise ValueError(f"Missing original XOP stock shares or value: {cells}")
            holdings.append({"sourceRow": len(holdings) + 1, "name": re.sub(r"\s*(?:\([a-z]\))+\s*$", "", label),
                             "filedName": label, "filedIndustry": industry, "balance": str(shares),
                             "valueUsd": str(value), "disposition": "candidate-equity"})
            subtotal += value
        else:
            raise ValueError(f"Unreconciled XOP stock row: {cells}")
    if industry or sum(int(item["valueUsd"]) for item in holdings) != dollars(rows[last + 1][-1]):
        raise ValueError("XOP stock holdings do not reconcile to the original common-stock total")
    return holdings


def read_nport(body, period, registration):
    root = ET.fromstring(body)
    for element in root.iter():
        element.tag = element.tag.rsplit("}", 1)[-1]
    info = root.find(".//genInfo")
    if (info is None or info.findtext("seriesId") != registration["seriesId"]
            or info.findtext("regCik") != registration["cik"] or info.findtext("repPdDate") != str(period)):
        raise ValueError("Unexpected XOP N-PORT registrant, series or period")
    holdings = []
    classes = set()
    for row_number, row in enumerate(root.findall(".//invstOrSec"), 1):
        name, title, category = [row.findtext(field) for field in ("name", "title", "assetCat")]
        payoff, cusip, lei = [row.findtext(field) for field in ("payoffProfile", "cusip", "lei")]
        balance, value = [Decimal(row.findtext(field)) for field in ("balance", "valUSD")]
        isin = row.find("identifiers/isin")
        isin = isin.get("value") if isin is not None else None
        valid_id = (re.fullmatch(r"[0-9A-Z]{9}", cusip or "") and cusip != "000000000") or (
            re.fullmatch(r"[A-Z]{2}[0-9A-Z]{9}[0-9]", isin or ""))
        equity = category == "EC" and payoff == "Long"
        if not name or not title or not category or not balance.is_finite() or not value.is_finite():
            raise ValueError(f"Malformed XOP N-PORT row {row_number}")
        if equity:
            security = (cusip, isin)
            if not valid_id or security in classes or balance <= 0 or value <= 0:
                raise ValueError(f"Unresolved XOP N-PORT equity at row {row_number}: {security}")
            classes.add(security)
        holdings.append({"sourceRow": row_number, "name": name, "title": title, "assetCategory": category,
                         "payoffProfile": payoff, "cusip": cusip, "isin": isin, "lei": lei,
                         "balance": str(balance), "valueUsd": str(value),
                         "disposition": "candidate-equity" if equity else "non-equity"})
    if not classes:
        raise ValueError("Missing XOP equity schedule")
    return holdings


def original_roster(registered, registration, catalogs, sec, local, decision):
    accession = registered["accession"]
    found = [(catalog, catalog["accessionNumber"].index(accession))
             for catalog in catalogs if accession in catalog["accessionNumber"]]
    if len(found) != 1:
        raise ValueError(f"Missing or ambiguous SEC submission {accession}")
    catalog, index = found[0]
    accepted, published, period, form, primary = [catalog[field][index] for field in (
        "acceptanceDateTime", "filingDate", "reportDate", "form", "primaryDocument")]
    prior_quarter = date(decision.year, decision.month - 2, 1) - timedelta(days=1)
    if (date.fromisoformat(period) != prior_quarter or date.fromisoformat(published) >= decision.date()
            or datetime.fromisoformat(accepted.replace("Z", "+00:00")) >= decision):
        raise ValueError(f"XOP filing {accession} was unavailable or for the wrong period")
    if form == "NPORT-P" and Path(primary).name == "primary_doc.xml":
        body = read_verified(local / f"{accession}.xml", registered["filingSha256"])
        archived = gzip.compress(body, mtime=0)
        holdings = read_nport(body, prior_quarter, registration)
    elif form in ("N-Q", "N-CSR", "N-CSRS") and re.fullmatch(r"\w+\.htm", primary):
        archived = (sec / f"{accession}.htm.gz").read_bytes()
        body = gzip.decompress(archived)
        if sha256(body) != registered["filingSha256"]:
            raise ValueError(f"XOP filing digest mismatch: {accession}")
        holdings = read_legacy(body, prior_quarter)
    else:
        raise ValueError(f"Unexpected XOP filing type {form} for {accession}")
    return {"accession": accession, "holdingsDate": period, "acceptedAt": accepted, "filedOn": published,
            "form": form, "scope": "all-nport-positions" if form == "NPORT-P" else "complete-common-stock-schedule",
            "source": f"https://www.sec.gov/Archives/edgar/data/1064642/{accession.replace('-', '')}/{Path(primary).name}",
            "filingSha256": registered["filingSha256"], "compressedFiling": preserve(archived)}, holdings


def calendar(body):
    match = re.search(r'<select id="form_selected_vintage_dates".*?</select>', body.decode(), re.S)
    revisions = re.findall(r'<option value="(\d{4}-\d{2}-\d{2})">', match[0]) if match else []
    if not revisions or len(set(revisions)) != len(revisions):
        raise ValueError("Missing or repeated ALFRED revision date")
    return sorted(date.fromisoformat(revision) for revision in revisions)


def vintage(series, expected_hash, revisions, local, cutoff, start):
    available = [event for event in revisions if event <= cutoff]
    if not available:
        if expected_hash is not None:
            raise ValueError(f"Unexpected {series} vintage before the first known release")
        return {"status": "no-archived-vintage", "firstArchivedVintage": str(revisions[0])}, {}
    if expected_hash is None:
        raise ValueError(f"Missing pinned {series} vintage at {cutoff}")
    body = read_verified(local / f"{series}-{cutoff}.csv", expected_hash)
    rows = csv.reader(io.StringIO(body.decode()))
    if next(rows) != ["observation_date", f"{series}_{cutoff:%Y%m%d}"]:
        raise ValueError(f"Unexpected ALFRED vintage label for {series} at {cutoff}")
    observations = {}
    prior = None
    for observed, value in rows:
        observed_on = date.fromisoformat(observed)
        if not start <= observed_on <= available[-1] or (prior is not None and observed_on <= prior):
            raise ValueError(f"{series} contains unordered or unavailable observations at {cutoff}")
        prior = observed_on
        if value in ("", "."):
            continue
        amount = float(value)
        if not math.isfinite(amount):
            raise ValueError(f"Invalid ALFRED value for {series} on {observed}")
        observations[observed_on] = amount
    if not observations:
        raise ValueError(f"Empty ALFRED vintage for {series} at {cutoff}")
    url = f"https://alfred.stlouisfed.org/graph/alfredgraph.csv?id={series}&vintage_date={cutoff}&cosd={start}&coed={cutoff}"
    return {"status": "vintage-available", "lastRevisionAtOrBeforeCutoff": str(available[-1]), "source": url,
            "observations": len(observations), "lastObservation": str(max(observations)),
            "sourceObject": preserve(body)}, observations


def regime(values, cutoff, rule):
    observations = sorted(values.items())
    latest = observations[-1][0] if observations else None
    recent_count, reference_count = rule["recentObservations"], rule["referenceObservations"]
    if len(observations) < recent_count + reference_count:
        return {"status": "insufficient-history", "observations": len(observations)}
    if (cutoff - latest).days > rule["maximumObservationAgeDays"]:
        return {"status": "stale-observations", "lastObservation": str(latest)}
    reference = observations[-recent_count - reference_count:-recent_count]
    recent = observations[-recent_count:]
    ranked = sorted(value for _, value in reference)
    lower = ranked[math.ceil(rule["lowerPercentile"] * reference_count) - 1]
    upper = ranked[math.ceil(rule["upperPercentile"] * reference_count) - 1]
    level = median(value for _, value in recent)
    return {"status": "classified", "regime": "low" if level < lower else "high" if level > upper else "middle",
            "recentMedian": round(level, 6), "referenceP25": round(lower, 6), "referenceP75": round(upper, 6),
            "firstReferenceObservation": str(reference[0][0]), "lastReferenceObservation": str(reference[-1][0]),
            "firstRecentObservation": str(recent[0][0]), "lastRecentObservation": str(latest)}


def recover(registration_path, sec, local):
    raw = registration_path.read_bytes()
    registration = json.loads(raw)
    if (registration["schemaVersion"], registration["fund"], registration["cik"], registration["seriesId"]) != (
            1, "XOP", "0001064642", "S000012319"):
        raise ValueError("Unexpected XOP registration")
    clocks = read_verified(RESEARCH / "reinvestment-input-registration.json", registration["formationClockRegistrationSha256"])
    formations = registration["formations"]
    if [item["decisionAt"] for item in formations] != [item["decisionAt"] for item in json.loads(clocks)["formations"]]:
        raise ValueError("XOP formations do not match the registered development closes")
    catalogs = [json.loads(read_verified(sec / name, digest)) for name, digest in registration["catalogs"].items()]
    summaries = []
    detail = []
    calendars = {}
    for series in SERIES:
        raw_calendar = read_verified(local / f"{series}-revisions.html", registration["series"][series]["revisionCalendarSha256"])
        calendars[series] = {"source": f"https://alfred.stlouisfed.org/series/downloaddata?seid={series}",
                             "object": preserve(gzip.compress(raw_calendar, mtime=0)), "revisions": calendar(raw_calendar)}
    rule = registration["regimeRule"]
    for item in formations:
        decision = datetime.fromisoformat(item["decisionAt"].replace("Z", "+00:00"))
        cutoff = date.fromisoformat(item["asOfDate"])
        if cutoff != decision.date() - timedelta(days=1):
            raise ValueError("ALFRED cutoff must be the calendar day strictly before formation")
        start = decision.date().replace(year=decision.year - 6)
        roster, holdings = original_roster(item, registration, catalogs, sec, local, decision)
        observations = {}
        vintages = {}
        for series in SERIES:
            vintages[series], observations[series] = vintage(
                series, item["seriesSha256"][series], calendars[series]["revisions"], local, cutoff, start)
        wti, gas, gasoline, diesel = (observations[series] for series in SERIES)
        crack = {day: 42 * (2 * gasoline[day] + diesel[day]) / 3 - wti[day]
                 for day in wti.keys() & gasoline.keys() & diesel.keys()}
        common = [row for row in holdings if row["disposition"] == "candidate-equity"]
        labels = sorted({row.get("filedIndustry") for row in common if row.get("filedIndustry")})
        summaries.append({"decisionAt": item["decisionAt"], "roster": roster, "equityRows": len(common),
                          "nonEquityRowsRetained": len(holdings) - len(common),
                          "filedFundIndustryCounts": {label: sum(row["filedIndustry"] == label for row in common) for label in labels},
                          "asOfDate": str(cutoff), "vintages": vintages,
                          "regimes": {"wti": regime(wti, cutoff, rule), "henryHub": regime(gas, cutoff, rule),
                                      "gulfRefiningGrossSpread": regime(crack, cutoff, rule)}})
        detail.append({"decisionAt": item["decisionAt"], "holdingsDate": roster["holdingsDate"], "holdings": holdings})
    source_hashes = {path.name: sha256(path.read_bytes()) for path in (Path(__file__), ROW_READER)}
    return {"schemaVersion": 1, "mode": "cyclical-formation-input-inventory", "registrationSha256": sha256(raw),
            "sourceCodeSha256": source_hashes,
            "alfredRevisionCalendars": {key: {name: value for name, value in entry.items() if name != "revisions"}
                                       for key, entry in calendars.items()},
            "formations": summaries, "holdingsDetail": preserve(gzip.compress(json.dumps(detail).encode(), mtime=0))}


if __name__ == "__main__":
    if len(sys.argv) != 5:
        raise SystemExit("Usage: valuation-research-cyclical-inputs.py REGISTRATION SEC_SOURCES ALFRED_AND_NPORT_SOURCES NEW_RECEIPT")
    registration_file, sec_sources, local_sources, target = map(Path, sys.argv[1:])
    result = recover(registration_file, sec_sources, local_sources)
    with target.open("x") as output:
        json.dump(result, output, indent=2)
        output.write("\n")
