"""Capture free SEC and market inputs for the listed Amber universe."""

import argparse
from datetime import date, datetime, timedelta, timezone
import hashlib
import json
from pathlib import Path
import runpy
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
TOOLS = Path(__file__).resolve().parent
SEC_DIRECTORY = "https://www.sec.gov/files/company_tickers_exchange.json"
AGENT = "Amber Research research@amberstocks.com"


def _load_refresh():
    return runpy.run_path(str(TOOLS / "valuation-research-refresh-company.py"))


def _load_public():
    return runpy.run_path(str(TOOLS / "valuation-research-company-public-packet.py"))


def latest_close(calendar):
    refresh = _load_refresh()
    day = datetime.now(timezone.utc).date()
    while True:
        try:
            close = refresh["exchange_close"](day.isoformat(), calendar)
        except ValueError:
            day -= timedelta(days=1)
            continue
        if close <= datetime.now(timezone.utc):
            return day.isoformat(), close
        day -= timedelta(days=1)


def read_hashed_json(path):
    raw = path.read_bytes()
    return json.loads(raw), hashlib.sha256(raw).hexdigest()


def resolve_live_cik(ticker, known_ciks, by_ticker):
    matches = by_ticker.get(ticker, [])
    cik = known_ciks.get(ticker)
    if cik is not None:
        normalized = str(cik).zfill(10)
        if any(str(row["cik"]).zfill(10) == normalized for row in matches):
            return cik
    if len(matches) == 1:
        return matches[0]["cik"]
    return cik


def collect(destination, companies_file, day=None, limit=None, live_index=None):
    if destination.exists():
        raise FileExistsError("Use a new packet directory for each public capture.")
    calendar = json.loads((ROOT / "research/valuation/prospective-calendar.json").read_text())
    if day:
        cutoff = _load_refresh()["exchange_close"](day, calendar)
        if cutoff > datetime.now(timezone.utc):
            raise ValueError("The capture requires a completed exchange close.")
    else:
        day, cutoff = latest_close(calendar)
    with urlopen(Request(SEC_DIRECTORY, headers={"User-Agent": AGENT, "Accept": "application/json"}), timeout=30) as response:
        raw = response.read(10 * 1024 * 1024 + 1)
    if not 0 < len(raw) <= 10 * 1024 * 1024:
        raise ValueError("Invalid SEC directory response size.")
    directory = json.loads(raw)
    fields = directory["fields"]
    listing_counts = {}
    by_ticker = {}
    for values in directory["data"]:
        row = dict(zip(fields, values, strict=True))
        ticker = row["ticker"].upper().replace(".", "-")
        cik = str(row["cik"]).zfill(10)
        listing_counts[cik] = listing_counts.get(cik, 0) + 1
        by_ticker.setdefault(ticker, []).append(row)
    companies, companies_hash = read_hashed_json(companies_file)
    live_index_hash = None
    if live_index:
        known_ciks = {row["ticker"].upper().replace(".", "-"): row.get("cik") for row in companies}
        companies, live_index_hash = read_hashed_json(live_index)
        for row in companies:
            ticker = row["ticker"].upper().replace(".", "-")
            row["cik"] = resolve_live_cik(ticker, known_ciks, by_ticker)
    roster, excluded = [], []
    seen = set()
    for company in companies:
        ticker = company["ticker"].upper().replace(".", "-")
        cik = str(company["cik"]).zfill(10) if company.get("cik") is not None else ""
        identity = (ticker, cik)
        if identity in seen:
            raise ValueError(f"Duplicate universe identity {ticker}/{cik}.")
        seen.add(identity)
        matches = [row for row in by_ticker.get(ticker, []) if str(row["cik"]).zfill(10) == cik]
        if not cik or len(matches) != 1:
            excluded.append({"ticker": ticker, "cik": cik, "reason": "sec-listing-identity-unresolved"})
        elif len(by_ticker[ticker]) != 1:
            excluded.append({"ticker": ticker, "cik": cik, "reason": "multiple-listing-identities"})
        elif matches[0]["exchange"] not in ("NYSE", "Nasdaq"):
            excluded.append({"ticker": ticker, "cik": cik, "reason": "unsupported-listing-exchange"})
        else:
            roster.append({"ticker": ticker, "cik": cik, "name": company["name"],
                           "exchange": matches[0]["exchange"], "securityId": matches[0]["exchange"] + ":" + ticker,
                           "listedClassCount": listing_counts[cik],
                           "universeMarketCapUsdMillions": company["marketCap"]})
    if limit is not None:
        roster = roster[:limit]
    destination.mkdir(parents=True)
    (destination / "sec-directory.json").write_bytes(raw)
    (destination / "roster.json").write_text(json.dumps(roster, sort_keys=True) + "\n")
    (destination / "universe.json").write_text(json.dumps({
        "formation": day, "cutoffUtc": cutoff.isoformat(), "universe": len(companies),
        "roster": len(roster), "limit": limit, "excluded": excluded, "directoryUrl": SEC_DIRECTORY,
        "directorySha256": hashlib.sha256(raw).hexdigest(),
        "companiesSha256": companies_hash,
        "liveIndexSha256": live_index_hash,
    }, indent=2) + "\n")
    _load_public()["capture"](destination, roster, day, cutoff, 125)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--companies", type=Path, default=ROOT / "src/data/generated/companies.json")
    parser.add_argument("--live-index", type=Path, help="full public Amber search index; supplemented with SEC issuer identities")
    parser.add_argument("--session", help="completed exchange session, default latest completed session")
    parser.add_argument("--limit", type=int, help="capture a bounded prefix for a trial")
    args = parser.parse_args()
    if args.limit is not None and args.limit <= 0:
        parser.error("--limit must be positive")
    collect(args.directory, args.companies, args.session, args.limit, args.live_index)
