"""Collect and verify a dated window for the three registered ETF benchmarks."""

import argparse
from datetime import date, datetime, time, timedelta, timezone
from hashlib import sha256
from importlib import import_module
import json
from pathlib import Path
import runpy
import subprocess
import sys
from tempfile import TemporaryDirectory
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen


SCRIPTS = Path(__file__).resolve().parent
TICKERS = ("SPY", "MDY", "IJR")
STATE_STREET = "https://www.ssga.com/library-content/products/fund-data/etfs/us/spdr-etf-historical-distributions.xlsx"
ISHARES = ("https://www.blackrock.com/varnish-api/blk-one01-product-data/product-data/api/v1/get-fund-document?"
           "appSubType=ISHARES&appType=PRODUCT_PAGE&component=fundDownload&locale=en_US&portfolioId=239774"
           "&targetSite=us-ishares&userType=individual")
NASDAQ_HEADERS = runpy.run_path(str(SCRIPTS / "valuation-research-prospective-nasdaq-intake.py"))["HEADERS"]
MAX_SOURCE_BYTES = 16 * 1024 * 1024


def utc_now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def source_requests(first, last):
    nasdaq_query = urlencode({
        "assetclass": "etf", "fromdate": first, "todate": last, "limit": (last - first).days + 1,
    })
    yahoo_query = urlencode({
        "period1": int(datetime.combine(first, time.min, timezone.utc).timestamp()),
        "period2": int(datetime.combine(last + timedelta(days=1), time.min, timezone.utc).timestamp()),
        "interval": "1d", "events": "div,splits,capitalGains",
    })
    for ticker in TICKERS:
        yield f"{ticker}-nasdaq.json", f"https://api.nasdaq.com/api/quote/{ticker}/historical?{nasdaq_query}", NASDAQ_HEADERS
        yield f"{ticker}-yahoo.json", f"https://query1.finance.yahoo.com/v8/finance/chart/{ticker}?{yahoo_query}", {
            "User-Agent": "Mozilla/5.0", "Accept": "application/json",
        }
    yield "state-street-distributions.xlsx", STATE_STREET, {}
    yield "ishares-ijr.xls", ISHARES, {}


def download(folder, name, url, headers):
    try:
        with urlopen(Request(url, headers=headers), timeout=20) as response:
            raw = response.read(MAX_SOURCE_BYTES + 1)
            delivered_url = response.geturl()
    except HTTPError as error:
        retry_after = error.headers.get("Retry-After")
        hint = f" (Retry-After {retry_after})" if retry_after else ""
        raise ValueError(f"Benchmark source {name} returned HTTP {error.code}{hint}.") from None
    except (URLError, TimeoutError) as error:
        raise ValueError(f"Could not retrieve benchmark source {name}: {error}.") from None
    if not raw or len(raw) > MAX_SOURCE_BYTES:
        raise ValueError(f"Empty or oversized benchmark source: {name}")
    observed_at = utc_now()
    (folder / name).write_bytes(raw)
    return {"name": name, "url": url, "deliveredUrl": delivered_url, "observedAt": observed_at,
            "bytes": len(raw), "sha256": sha256(raw).hexdigest()}


def receipt(command, path):
    result = subprocess.run(command, check=True, stdout=subprocess.PIPE, timeout=60)
    document = json.loads(result.stdout)
    path.write_bytes(result.stdout)
    return document


def collect(first, last, calendar_path, archive):
    started_at = utc_now()
    if not first < last <= datetime.fromisoformat(started_at).date():
        raise ValueError("Supply an ordered window of dates through a completed session.")
    calendar_bytes = calendar_path.read_bytes()
    coverage = json.loads(calendar_bytes)
    if not coverage["from"] <= first.isoformat() < last.isoformat() <= coverage["through"]:
        raise ValueError("The supplied exchange calendar does not cover the requested window.")
    try:
        import_module("lxml.etree")
        import_module("openpyxl")
    except ImportError as error:
        raise ValueError(f"The benchmark normalizer needs lxml and openpyxl: {error}.") from None
    archive.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix=".benchmark-", dir=archive) as staging:
        folder = Path(staging) / "delivery"
        folder.mkdir()
        calendar = folder / "calendar.json"
        calendar.write_bytes(calendar_bytes)
        sources = [download(folder, name, url, headers) for name, url, headers in source_requests(first, last)]
        normalization = folder / "normalization.json"
        receipt([sys.executable, str(SCRIPTS / "valuation-research-benchmark-inputs.py"), str(folder),
                 first.isoformat(), last.isoformat(), str(folder)], normalization)
        verified = folder / "verification.json"
        report = receipt(["node", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
                          str(SCRIPTS / "valuation-research-benchmark-rehearsal.ts"), str(folder),
                          str(calendar), str(normalization)], verified)
        if datetime.fromisoformat(report["lastClose"].replace("Z", "+00:00")) > datetime.fromisoformat(started_at):
            raise ValueError("Start collection after the last requested exchange session has closed.")
        funds = report["benchmarks"]
        if len(funds) != len(TICKERS) or {row["ticker"] for row in funds} != set(TICKERS):
            raise ValueError("The benchmark delivery must verify all three registered funds.")
        report_pins = {pin["name"]: pin["sha256"] for pin in report["sources"]}
        if any(report_pins.get(source["name"]) != source["sha256"] for source in sources):
            raise ValueError("The benchmark verification did not use the complete downloaded sources.")
        document = {"schemaVersion": 1, "from": first.isoformat(), "through": last.isoformat(),
                    "startedAt": started_at, "verifiedAt": utc_now(), "sources": sources,
                    "collectorSha256": sha256(Path(__file__).read_bytes()).hexdigest(),
                    "verificationSha256": sha256(verified.read_bytes()).hexdigest()}
        (folder / "collection.json").write_text(json.dumps(document, indent=2) + "\n")
        published = archive / f"{first}_{last}_{Path(staging).name.removeprefix('.benchmark-')}"
        folder.rename(published)
    return {"archive": str(published), "lastClose": report["lastClose"], "benchmarks": funds}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("from_date", type=date.fromisoformat)
    parser.add_argument("through_date", type=date.fromisoformat)
    parser.add_argument("calendar", type=Path)
    parser.add_argument("archive", type=Path)
    args = parser.parse_args()
    try:
        print(json.dumps(collect(args.from_date, args.through_date, args.calendar, args.archive.resolve()), indent=2))
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        parser.exit(1, f"{error}\n")
