"""Archive public Nasdaq prices and dividends for the frozen continuing-position screen."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from gzip import compress, decompress
from hashlib import sha256
import json
from pathlib import Path
import re
import runpy
from threading import Event, Lock
from time import monotonic, sleep
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen


STUDY = "historical-ranking-2020q2"
RESEARCH = Path("research/valuation")
REGISTRATION = RESEARCH / (STUDY + "-continuing-registration.json")
NASDAQ = "https://api.nasdaq.com/api/quote/"
HEADERS = runpy.run_path(str(Path(__file__).with_name("valuation-research-prospective-nasdaq-intake.py")))["HEADERS"]
MAX_BYTES = 4 * 1024 * 1024


def read_study(archive):
    registry_bytes = REGISTRATION.read_bytes()
    registry = json.loads(registry_bytes)
    for file, expected in registry["sourceSha256"].items():
        if sha256((RESEARCH / file).read_bytes()).hexdigest() != expected:
            raise ValueError(f"Registered source changed: {file}")
    directory = archive / STUDY
    raw = (directory / "private-market-positions.json").read_bytes()
    if sha256(raw).hexdigest() != registry["privatePositionsSha256"]:
        raise ValueError("The continuing-position screen requires the original market availability snapshot")
    report = json.loads(raw)
    if report["formationSha256"] != registry["formationSha256"]:
        raise ValueError("The source rows and ranking freeze differ")
    eligible = [row for row in report["positions"] if row["size"] in registry["sizes"] and row["status"] in registry["eligibleStatuses"]]
    symbols = [row["ticker"] for row in eligible]
    if len(symbols) != len(set(symbols)) or not all(re.fullmatch(r"[A-Z0-9.-]+", symbol) for symbol in symbols):
        raise ValueError("Invalid source-screen tickers")
    return directory, sha256(registry_bytes).hexdigest(), registry, report["positions"], sorted(eligible, key=lambda row: row["ticker"])


def requests(registry, positions):
    query = urlencode({"assetclass": "stocks", "fromdate": registry["window"]["first"], "todate": registry["window"]["last"], "limit": 5000})
    for row in positions:
        ticker = row["ticker"]
        base = NASDAQ + quote(ticker, safe="") + "/"
        yield ticker, "historical", base + "historical?" + query
        yield ticker, "dividends", base + "dividends?assetclass=stocks"


def read_record(directory, ticker, kind, url):
    stub = directory / (ticker + "-" + kind)
    pin = json.loads(stub.with_name(stub.name + ".json").read_bytes())
    payload = stub.with_name(stub.name + ".gz")
    raw = decompress(payload.read_bytes()) if "sha256" in pin else None
    if (pin["ticker"], pin["kind"], pin["url"]) != (ticker, kind, url) or raw is not None and (
            pin["bytes"] != len(raw) or pin["sha256"] != sha256(raw).hexdigest()):
        raise ValueError(f"The archived source changed: {ticker} {kind}")
    return pin, raw


def collect_sources(directory, source_requests, headers, interval=0.22):
    directory.mkdir(exist_ok=True)
    paused = Event()
    gate = Lock()
    previous = 0.0

    def record(request):
        nonlocal previous
        ticker, kind, url = request
        pin_file = directory / (ticker + "-" + kind + ".json")
        payload = directory / (ticker + "-" + kind + ".gz")
        if pin_file.exists():
            pin, _ = read_record(directory, ticker, kind, url)
            return pin
        with gate:
            sleep(max(0, previous + interval - monotonic()))
            previous = monotonic()
        pin = {"ticker": ticker, "kind": kind, "url": url}
        raw = None
        if paused.is_set():
            pin["availability"] = "provider-access-limited"
        else:
            try:
                with urlopen(Request(url, headers=headers), timeout=22) as response:
                    received = response.read(MAX_BYTES + 1)
                if not received or len(received) > MAX_BYTES:
                    pin["availability"] = "empty-or-oversized"
                else:
                    json.loads(received)
                    raw = received
            except HTTPError as error:
                if error.code in (403, 429):
                    paused.set()
                pin["availability"] = f"http-{error.code}"
            except (URLError, OSError):
                pin["availability"] = "provider-unavailable"
            except ValueError:
                pin["availability"] = "invalid-source-json"
        if raw is not None:
            with payload.open("xb") as stream:
                stream.write(compress(raw, mtime=0))
            pin.update(availability="archived", sha256=sha256(raw).hexdigest(), bytes=len(raw))
        with pin_file.open("x") as stream:
            json.dump(pin, stream)
        return pin

    with ThreadPoolExecutor(max_workers=3) as pool:
        return list(pool.map(record, source_requests))


def collect(archive):
    study, registration_sha, registry, _, targets = read_study(archive)
    sources = collect_sources(study / "nasdaq-continuing", requests(registry, targets), HEADERS)
    return {"schemaVersion": 1, "registrationSha256": registration_sha, "formationSha256": registry["formationSha256"],
            "sources": sources}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    args = parser.parse_args()
    print(json.dumps(collect(args.archive), indent=2))
