"""Rerun the dated company screen with independently identified omitted SPY classes."""

import argparse
from datetime import datetime
import gzip
import json
from pathlib import Path
import re
import runpy
from xml.etree import ElementTree

HERE = Path(__file__).resolve().parent
REFRESH = runpy.run_path(str(HERE / "valuation-research-refresh-company.py"))
CURRENT, READ, HASH, RESEARCH = (REFRESH[key] for key in ("CURRENT", "READ", "HASH", "RESEARCH"))
RECEIPT = RESEARCH / "operating-company-universe-coverage-receipt.json"


def write_json(path, data):
    path.write_text(json.dumps(data, sort_keys=True) + "\n")


def holdings(path, fund, cutoff):
    raw = path.read_bytes()
    assert HASH(raw) == fund["xmlSha256"]
    assert datetime.fromisoformat(fund["acceptedAt"]) < cutoff
    xml = ElementTree.fromstring(raw)
    assert int(xml.findtext(".//{*}regCik")) == int(fund["cik"])
    if fund["series"]:
        assert xml.findtext(".//{*}seriesId") == fund["series"]
    return [row for row in xml.findall(".//{*}invstOrSec")
            if [row.findtext("{*}" + key) for key in ("assetCat", "payoffProfile", "curCd")] == ["EC", "Long", "USD"]]


def isin(row):
    value = row.find("./{*}identifiers/{*}isin")
    return value.get("value") if value is not None else None


def matching_class(cusip, sedol, spy, ivv):
    if not sedol or not re.fullmatch(r"[A-Z0-9]{7}", sedol):
        return None
    matches = []
    for row in ivv:
        if row.findtext("{*}cusip") == cusip or any(
            item.get("otherDesc") == "Inhouse Asset ID" and
            (item.get("value") == cusip or re.fullmatch(f"S{sedol}[0-9]", item.get("value", "")))
            for item in row.findall("./{*}identifiers/{*}other")
        ):
            matches.append(row)
    if len(matches) != 1:
        return None
    class_id = isin(matches[0])
    if not class_id or not re.fullmatch(r"[A-Z]{2}[A-Z0-9]{9}[0-9]", class_id):
        return None
    corroborating = [row for row in spy if isin(row) == class_id]
    return class_id if len(corroborating) == 1 and corroborating[0].findtext("{*}cusip") in (cusip, "000000000", "N/A") else None


def supplement(base, cover, funds, cta, output, calendar, releases, original_statements, original_share_counts, *,
               formation_inputs=False):
    audit = READ(RECEIPT)
    screen_file = cover / "screen-full.json"
    assert HASH(screen_file.read_bytes()) == audit["objects"]["screen.json"]
    screen = READ(screen_file)
    day = screen["formation"]
    base_report = READ(base / "pins/report.json")
    cutoff = datetime.fromisoformat(base_report["referenceSession"]["closeAt"])
    assert day == base_report["referenceSession"]["date"] and cutoff == datetime.fromisoformat(screen["cutoff"])
    sponsor_file, old_ledger = (base / "pins" / name for name in ("spy-sponsor-daily.xlsx", "class-ledger.json"))
    assert HASH(old_ledger.read_bytes()) == base_report["classLedgerSha256"]
    assert HASH(sponsor_file.read_bytes()) == base_report["sponsor"]["sourceSha256"] == screen["sourceSha256"]["spy.xlsx"]
    assert HASH(cta.read_bytes()) == base_report["ctaLeadLedgerSha256"]
    marks = READ(cta)
    assert marks["session"] == day and marks["sourceSha256"] == base_report["ctaSourceSha256"]
    fund_pins = {fund["ticker"]: fund for fund in base_report["funds"]}
    spy, ivv = (holdings(funds / f"{ticker}.xml", fund_pins[ticker], cutoff) for ticker in ("SPY", "IVV"))
    listings_file = cover / "sec-exchange.json"
    assert HASH(listings_file.read_bytes()) == screen["sourceSha256"]["sec-exchange.json"]
    listings = READ(listings_file)
    assert listings["fields"] == ["cik", "name", "ticker", "exchange"]
    assert CURRENT["sponsor_holdings"](sponsor_file)[0] == day
    _, sponsor = CURRENT["sponsor_holdings"](sponsor_file, include_sedol=True)
    by_ticker = {}
    for cusip, position in sponsor.items():
        ticker = REFRESH["normalized_ticker"](position["shareTicker"])
        assert ticker not in by_ticker
        by_ticker[ticker] = (cusip, position)
    original_limit = READ(CURRENT["REGISTER"])["issuerLimit"]
    original_roster = CURRENT["sponsor_roster"](old_ledger, sponsor_file, day, original_limit)
    assert len(original_roster) == original_limit
    existing = {row["cik"] for row in original_roster}
    original_rows = READ(old_ledger)
    rows = [row for row in original_rows if row["cik"] in existing]
    supplemental_rows = []
    candidates = []
    for candidate in screen["discoveryLeads"]:
        if candidate.get("priceLead", {}).get("status") != "daily-and-fund-price-match" or not candidate["inSpy"]:
            continue
        ticker, cik = candidate["ticker"], f"{candidate['cik']:010}"
        assert cik not in existing
        cusip, position = by_ticker[ticker]
        class_id = matching_class(cusip, position["sedol"], spy, ivv)
        matches = [row for row in listings["data"] if REFRESH["normalized_ticker"](row[2]) == ticker
                   and row[3] in ("NYSE", "Nasdaq")]
        assert class_id and len(matches) == 1 and matches[0][0] == candidate["cik"], ticker
        exchange = matches[0][3].upper()
        cta_price = None
        if exchange == "NYSE":
            quote = marks["quotes"][ticker]
            cta_price = float(quote["close"])
            assert quote["venue"] == exchange and cta_price == candidate["priceLead"]["dailyCloseUsd"]
        supplemental_rows.append({"cik": cik, "ticker": ticker, "cusip": cusip, "securityId": "ISIN:" + class_id,
                                  "exchange": exchange, "exactClass": True, "ctaCloseLead": cta_price})
        candidates.append(candidate)

    augmented = output / "packet"
    pins, public = augmented / "pins", augmented / "public"
    pins.mkdir(parents=True)
    public.mkdir()
    for source in (base / "pins").iterdir():
        if source.name not in ("class-ledger.json", "report.json"):
            (pins / source.name).symlink_to(source.resolve())
    for kind in ("catalogs", "facts", "chart"):
        folder = public / kind
        folder.mkdir()
        for source in (base / "public" / kind).iterdir():
            (folder / source.name).symlink_to(source.resolve())
    ledger = pins / "class-ledger.json"
    write_json(ledger, rows + supplemental_rows)
    identities = {row["ticker"]: row["securityId"] for row in supplemental_rows}
    class_proof = base_report | {"supplementalClasses": identities, "universeCoverageSha256": HASH(screen_file.read_bytes())}
    write_json(pins / "report.json", class_proof | {"classLedgerSha256": HASH(ledger.read_bytes())})

    capture = READ(base / "public/capture.json")
    for candidate in candidates:
        ticker, cik = candidate["ticker"], f"{candidate['cik']:010}"
        source_hashes = candidate["filingScreen"]["rawSourceSha256"]
        for kind, file, key, digest in (("catalogs", f"{cik}.json.gz", "catalog", source_hashes["catalog"]),
                                       ("facts", f"{cik}.json.gz", "facts", source_hashes["companyFacts"]),
                                       ("chart", f"{ticker}.json.gz", "dailyChart", candidate["priceLead"]["sourceSha256"])):
            raw = ((cover / "charts" / f"{ticker}.json").read_bytes() if kind == "chart" else
                   gzip.decompress((cover / kind / file).read_bytes()))
            assert HASH(raw) == digest
            target = public / kind / file
            with target.open("xb") as stream:
                stream.write(gzip.compress(raw, mtime=0))
            capture["files"][f"{kind}/{file}"] = {"source": key, "sha256": digest}
    expanded_limit = original_limit + len(candidates)
    capture["requestedIssuers"] = expanded_limit
    write_json(public / "capture.json", capture)
    verified_roster = CURRENT["sponsor_roster"](ledger, sponsor_file, day, expanded_limit)
    assert {row["cik"] for row in verified_roster} == existing | {f"{row['cik']:010}" for row in candidates}
    snapshot = REFRESH["refresh"](augmented, calendar, releases, original_statements=original_statements,
                                  original_share_counts=original_share_counts, issuer_limit=expanded_limit,
                                  formation_inputs=formation_inputs)
    rolling = output / "roll-forward-pins"
    rolling.mkdir()
    full = {row["cusip"]: row for row in original_rows}
    full.update((row["cusip"], row) for row in supplemental_rows)
    rolling_ledger = rolling / "class-ledger.json"
    write_json(rolling_ledger, list(full.values()))
    write_json(rolling / "report.json", class_proof | {"classLedgerSha256": HASH(rolling_ledger.read_bytes()),
               "issuerLimit": expanded_limit})
    return snapshot


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for filename in ("base", "cover", "funds", "cta", "output"):
        parser.add_argument(filename, type=Path)
    parser.add_argument("--calendar", type=Path, default=RESEARCH / "prospective-calendar.json")
    for flag in ("releases", "original-statements", "original-share-counts"):
        parser.add_argument(f"--{flag}", type=Path, required=True)
    parser.add_argument("--formation-inputs", action="store_true", help="emit the verified dated inputs for the expanded company book")
    args = parser.parse_args()
    result = supplement(args.base, args.cover, args.funds, args.cta, args.output, args.calendar, args.releases,
                        args.original_statements, args.original_share_counts, formation_inputs=args.formation_inputs)
    print(REFRESH["DECISION"]["snapshot_json"](result))
