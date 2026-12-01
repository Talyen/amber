"""Verify the share class and source share units for the public operating roster."""

import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import gzip
import hashlib
import json
from pathlib import Path
import re
from threading import Lock
from time import monotonic, sleep
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from xml.etree.ElementTree import ParseError

from valuation_research_share_cover import verify_share_cover


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def instant(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def screen(sources, output, mode):
    funding_bytes = (sources / "financial-report.json").read_bytes()
    funding = json.loads(funding_bytes)
    raw_inputs = (sources / "financial-ledger.json").read_bytes()
    assert funding["outputLedgerSha256"] == sha(raw_inputs)
    live_close = funding.get("formationDecisionClose")
    if live_close is None:
        live_close = json.loads(Path("research/valuation/prospective-registration.json").read_text())["schedule"]["firstFormationClose"]
    rehearsal = instant(funding["decision"]["closeAt"])
    cutoff = instant(live_close)
    confirmed = [row for row in json.loads(raw_inputs) if row["evidence"] and row["evidence"].get("inputs")]
    cache = sources / "prospective-filed-covers"
    cache.mkdir(exist_ok=True)
    capacity = Counter(row["cik"] for row in confirmed)
    pacing = Lock()
    start_after = 0
    paused = False

    def download(url):
        nonlocal start_after, paused
        with pacing:
            if paused:
                return None
            sleep(max(0, start_after - monotonic()))
            start_after = monotonic() + 0.25
        try:
            request = Request(url, headers={"User-Agent": "AmberStocks research@amberstocks.com", "Accept": "application/xml"})
            with urlopen(request, timeout=20) as response:
                return response.read()
        except HTTPError as error:
            response = error.read(4096).lower() if error.code == 403 else b""
            blocked = b"request rate threshold exceeded" in response or b"undeclared automated tool" in response
            if error.code == 429 or blocked:
                with pacing:
                    paused = True
            return None
        except (TimeoutError, URLError):
            return None

    def verify(row):
        identity = {key: row[key] for key in ("size", "securityId", "ticker", "cik")}
        filing = row["evidence"]["inputs"]["filing"]
        cik = row["cik"]
        accession = filing["accession"]
        published = filing.get("publishedAt")
        assert instant(filing["acceptedAt"]) < rehearsal <= cutoff
        if published:
            assert published < funding["decision"]["date"]
        assert re.fullmatch(r"\d{10}-\d{2}-\d{6}", accession)
        directory = f"https://www.sec.gov/Archives/edgar/data/{int(cik)}/{accession.replace('-', '')}/"
        url = re.sub(r"\.html?$", "_htm.xml", filing["source"], flags=re.IGNORECASE)
        assert url.startswith(directory)
        assert re.fullmatch(r"[a-zA-Z0-9_.-]+\.xml", url[len(directory):])
        key = {**identity, "accession": accession, "source": url}
        if capacity[cik] > 1:
            return {**key, "status": "multiple-traded-classes-require-reconciliation"}
        path = cache / (f"{cik}-{accession}.xml.gz")
        if path.exists():
            raw = gzip.decompress(path.read_bytes())
        elif mode == "collect":
            raw = download(url)
            if not raw:
                return {**key, "status": "cover-unavailable"}
            temp = path.with_suffix(".part")
            temp.write_bytes(gzip.compress(raw, mtime=0))
            temp.replace(path)
        else:
            return {**key, "status": "cover-unavailable"}
        try:
            status, period, symbols, venues, shares = verify_share_cover(
                raw, cik, filing["periodEnd"], filing["acceptedAt"], row["ticker"], row["exchange"], exact_date=True,
            )
        except ParseError:
            return {**key, "status": "invalid-original-instance", "sha256": sha(raw)}
        if status == "verified-single-class-cover":
            last_diluted = row["evidence"]["inputs"]["annuals"][-1]["dilutedShares"] * 1_000_000
            _, shares_outstanding = shares[0]
            if not 2 / 3 <= last_diluted / shares_outstanding <= 1.5:
                status = "filing-share-basis-diverges"
        return {**key, "status": status, "sha256": sha(raw), "exactPeriodEnd": period,
                "filedSymbols": symbols, "filedVenues": venues, "shareRecords": shares}

    with ThreadPoolExecutor(max_workers=4) as pool:
        rows = list(pool.map(verify, confirmed))
    if mode == "collect" and paused:
        raise RuntimeError("EDGAR paused the original cover collection. Reuse the saved inputs before retrying.")
    raw = (json.dumps(rows, indent=2) + "\n").encode()
    with output.open("xb") as file:
        file.write(raw)
    coverage = {}
    present = {row["size"] for row in rows}
    sizes = ("large",) if present == {"large"} else ("large", "mid", "small") if "large" in present else ("mid", "small")
    for size in sizes:
        sleeve = [row for row in rows if row["size"] == size]
        statuses = dict(sorted(Counter(row["status"] for row in sleeve).items()))
        coverage[size] = {"financiallyReadyPositions": len(sleeve),
                          "verifiedShareBasisIssuers": len({row["cik"] for row in sleeve if row["status"] == "verified-single-class-cover"}),
                          "status": statuses}
    return {"schemaVersion": 1, "scope": "Original share class and filed share counts at the financial rehearsal cutoff.",
            "decision": funding["decision"], "financialReceiptSha256": sha(funding_bytes),
            "inputLedgerSha256": funding["outputLedgerSha256"], "outputLedgerSha256": sha(raw),
            "coverage": coverage}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("sources", type=Path)
    cli.add_argument("mode", choices=("collect", "replay"))
    cli.add_argument("output", type=Path)
    args = cli.parse_args()
    print(json.dumps(screen(args.sources, args.output, args.mode), indent=2))
