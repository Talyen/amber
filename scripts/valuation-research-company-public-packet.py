"""Collect original public inputs for a dated company valuation roster."""

from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, time, timedelta, timezone
import gzip
import hashlib
from http.client import HTTPException
import json
import math
from pathlib import Path
import runpy
from tempfile import TemporaryDirectory
from threading import Lock
from time import monotonic, sleep
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, quote, urlencode, urlsplit, urlunsplit
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo


EDGAR = "https://data.sec.gov"
MARKET = "https://query1.finance.yahoo.com/v8/finance/chart/"
SPONSOR = "https://www.ssga.com/library-content/products/fund-data/etfs/us/holdings-daily-us-en-spy.xlsx"
AGENT = "Amber Research research@amberstocks.com"
MAX_JSON_BYTES = 40 * 1024 * 1024


class PublicSources:
    def __init__(self):
        self.sec_lock = Lock()
        self.sec_next = 0.0

    def get_bytes(self, url, sec, accept="application/json"):
        for attempt in range(4):
            if sec:
                with self.sec_lock:
                    delay = self.sec_next - monotonic()
                    if delay > 0:
                        sleep(delay)
                    self.sec_next = monotonic() + 0.22
            agent = AGENT if sec else "Mozilla/5.0"
            try:
                with urlopen(Request(url, headers={"User-Agent": agent, "Accept": accept}), timeout=18) as response:
                    raw = response.read(MAX_JSON_BYTES + 1)
                if not 0 < len(raw) <= MAX_JSON_BYTES:
                    raise ValueError("invalid response size")
                return raw
            except HTTPError as error:
                if attempt == 3 or error.code not in (429, 500, 502, 503, 504):
                    raise
            except (URLError, TimeoutError, HTTPException, ConnectionError):
                if attempt == 3:
                    raise
            sleep(0.5 * 2 ** attempt)
        raise AssertionError("No public request was attempted.")

    def get(self, url, sec):
        raw = self.get_bytes(url, sec)
        return raw, json.loads(raw)


def quote_url(ticker, formation, filing_age):
    day = date.fromisoformat(formation)
    start = datetime.combine(day - timedelta(days=filing_age + 7), time(), timezone.utc)
    end = datetime.combine(day + timedelta(days=1), time(), timezone.utc)
    query = urlencode({"period1": int(start.timestamp()), "period2": int(end.timestamp()),
                       "interval": "1d", "events": "div,splits"})
    return MARKET + quote(ticker, safe="") + "?" + query


def capture_chart(sources, url, ticker, formation):
    """Retry an incomplete same-session close using Yahoo's alternate endpoint."""
    alternate = url.replace("https://query1.finance.yahoo.com/", "https://query2.finance.yahoo.com/", 1)
    last_valid = None
    last_error = None
    # A cached date range can lack the final bar on both hosts. Ask again with
    # one extra week of history, preserving the close cutoff and split events.
    parts = urlsplit(url)
    query = parse_qs(parts.query)
    wider = url
    if "period1" in query:
        query["period1"] = [str(int(query["period1"][0]) - 7 * 86400)]
        wider = urlunsplit(parts._replace(query=urlencode(query, doseq=True)))
    wider_alternate = wider.replace("https://query1.finance.yahoo.com/", "https://query2.finance.yahoo.com/", 1)
    for candidate in (url, alternate, wider, wider_alternate):
        try:
            raw, document = sources.get(candidate, False)
            chart, = document["chart"]["result"]
            if chart["meta"]["symbol"] != ticker or chart["meta"]["currency"] != "USD":
                raise ValueError("chart identity mismatch")
            quote = chart["indicators"]["quote"][0]
            timestamps = chart.get("timestamp", [])
            closes = quote["close"] if timestamps else []
            volumes = quote.get("volume", [])
            marks = {}
            for index, timestamp in enumerate(timestamps):
                if index < len(closes):
                    day = datetime.fromtimestamp(timestamp, ZoneInfo("America/New_York")).date().isoformat()
                    marks[day] = (closes[index], volumes[index] if index < len(volumes) else None)
            last_valid = (raw, document, candidate)
            close, volume = marks.get(formation, (None, None))
            if (isinstance(close, (float, int)) and math.isfinite(close) and close > 0 and
                    isinstance(volume, (float, int)) and math.isfinite(volume) and volume > 0):
                return last_valid
        except (HTTPError, URLError, TimeoutError, HTTPException, ConnectionError, ValueError, TypeError,
                KeyError, IndexError, OverflowError) as error:
            last_error = error
        sleep(0.5)
    if last_valid:
        return last_valid
    if last_error:
        raise last_error
    raise ValueError("market quote unavailable")


def collect_session(directory, sponsor_holdings, exchange_close, calendar):
    with urlopen(Request(SPONSOR, headers={"User-Agent": "Mozilla/5.0", "Accept-Encoding": "identity"}), timeout=18) as response:
        workbook = response.read(2 * 1024 * 1024 + 1)
    if not 0 < len(workbook) <= 2 * 1024 * 1024:
        raise ValueError("Invalid size for the sponsor workbook.")
    sponsor = directory / "spy-sponsor-daily.xlsx"
    sponsor.write_bytes(workbook)
    day, _ = sponsor_holdings(sponsor)
    if exchange_close(day, calendar) > datetime.now(timezone.utc):
        raise ValueError(f"The sponsor workbook dates to a session that has yet to close: {day}")
    script_folder = Path(__file__).resolve().parent
    cta = runpy.run_path(str(script_folder / "valuation-research-cta-download.py"))
    price = runpy.run_path(str(script_folder / "valuation-research-cta-price-screen.py"))
    official_session = date.fromisoformat(day)
    receipt = cta["download_cta"](directory, official_session)
    original = directory / (official_session.strftime("%Y%m%d") + ".csv.gz")
    lead_quotes = price["primary_participant_closes"](original, day)
    assert lead_quotes["sourceSha256"] == receipt["sha256"]
    quotes = directory / "cta-close-leads.json"
    quotes.write_text(json.dumps(lead_quotes, indent=2) + "\n")
    (directory / "sponsor-source.json").write_text(json.dumps(
        {"formation": day, "url": SPONSOR, "sha256": hashlib.sha256(workbook).hexdigest()}, indent=2) + "\n")
    return sponsor, quotes


def capture(packet, roster, formation, cutoff, filing_age):
    destination = packet / "public"
    if destination.exists():
        raise FileExistsError("The dated packet already contains a public capture.")
    assert len({r["ticker"] for r in roster}) == len({r["cik"] for r in roster}) == len(roster)
    sources = PublicSources()
    expected = ("catalogs", "facts", "chart")
    with TemporaryDirectory(prefix=".public-stage-", dir=packet) as temporary:
        data = Path(temporary) / "public"
        for name in expected:
            (data / name).mkdir(parents=True)

        def issuer(row):
            cik, ticker = row["cik"], row["ticker"]
            specs = (
                ("catalogs", cik, f"{EDGAR}/submissions/CIK{cik}.json"),
                ("facts", cik, f"{EDGAR}/api/xbrl/companyfacts/CIK{cik}.json"),
                ("chart", ticker, quote_url(ticker, formation, filing_age)),
            )
            observations = {}
            for kind, identity, url in specs:
                name = f"{kind}/{identity}.json.gz"
                sec = kind != "chart"
                evidence = {"url": url}
                try:
                    if sec:
                        raw, document = sources.get(url, sec)
                    else:
                        raw, document, evidence["url"] = capture_chart(sources, url, ticker, formation)
                    if sec:
                        if int(document["cik"]) != int(cik):
                            raise ValueError("CIK mismatch")
                        structure = document["filings"]["recent"] if kind == "catalogs" else document["facts"]
                        if not isinstance(structure, dict):
                            raise ValueError("invalid issuer facts or filing catalog")
                    if not sec:
                        chart, = document["chart"]["result"]
                        if chart["meta"]["symbol"] != ticker or chart["meta"]["currency"] != "USD":
                            raise ValueError("chart identity mismatch")
                except HTTPError as error:
                    evidence["unavailable"] = f"http-{error.code}"
                except (URLError, TimeoutError, HTTPException, ConnectionError, ValueError, TypeError, KeyError) as error:
                    evidence["unavailable"] = type(error).__name__
                else:
                    evidence["sha256"] = hashlib.sha256(raw).hexdigest()
                    (data / name).write_bytes(gzip.compress(raw, mtime=0))
                observations[name] = evidence
            return observations

        receipts = {}
        with ThreadPoolExecutor(max_workers=4) as pool:
            for result in pool.map(issuer, roster):
                receipts.update(result)
        assert len(receipts) == len(roster) * len(expected)
        for name in expected:
            if not any(key.startswith(name + "/") and "sha256" in value for key, value in receipts.items()):
                raise RuntimeError(f"The public source returned no usable {name} data.")
        manifest = {"formation": formation, "cutoffUtc": cutoff.isoformat(), "requestedIssuers": len(roster),
                    "retrievedAtUtc": datetime.now(timezone.utc).isoformat(), "files": receipts}
        (data / "capture.json").write_text(json.dumps(manifest, indent=2) + "\n")
        data.rename(destination)
