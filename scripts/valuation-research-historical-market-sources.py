"""Collect public market evidence after the June 2020 ranking portfolios are frozen."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
from pathlib import Path
import re
from time import sleep
from urllib.error import HTTPError
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen


RESEARCH = Path("research/valuation")
STUDY = "historical-ranking-2020q2"
DOLT_API = "https://www.dolthub.com/api/v1alpha1/post-no-preference/stocks/master"
SEC = "https://www.sec.gov/Archives/edgar/data"
TERMINAL_FILINGS = {
    "SPY": SEC + "/884394/000175272425211156/primary_doc.xml",
    "MDY": SEC + "/936958/000175272425204983/primary_doc.xml",
    "IJR": SEC + "/1100663/000175272425205172/primary_doc.xml",
}
DEAL_SOURCE = ("https://raw.githubusercontent.com/quotelinks/us-delisted-companies/"
               "eb0f8e91030a405636098b2c77b44348d5753612/delisted_companies.csv")


def freeze(archive):
    receipt = json.loads((RESEARCH / f"{STUDY}-freeze.json").read_bytes())
    raw = (archive / STUDY / "formation.json").read_bytes()
    if sha256(raw).hexdigest() != receipt["formationSha256"]:
        raise ValueError("The holdings differ from the recorded ranking freeze")
    formation = json.loads(raw)
    if formation["registrationSha256"] != sha256((RESEARCH / f"{STUDY}-registration.json").read_bytes()).hexdigest():
        raise ValueError("The market request differs from the registered study")
    return receipt, formation


def dolt_requests(formation):
    policy = formation["policy"]
    requested = sorted({row["ticker"] for row in formation["securities"]} | set(policy["benchmark"]["bySize"].values()))
    revision = policy["marketRevision"]
    entry, terminal, exit_date = policy["scheduledEntryAt"][:10], policy["terminalHoldingsDate"], policy["portfolioExitAt"][:10]
    if not all(re.fullmatch(r"[A-Z0-9.-]+", symbol) for symbol in requested):
        raise ValueError("Market requests require unambiguous archive tickers within the registered roster")
    for start in range(0, len(requested), 12):
        index = start // 12 + 1
        symbols = ",".join(json.dumps(symbol) for symbol in requested[start:start + 12])
        closes = (f"SELECT act_symbol,date,close,volume FROM ohlcv AS OF '{revision}' "
                  f"WHERE act_symbol IN ({symbols}) AND date IN ('{entry}','{terminal}','{exit_date}') AND volume>0 "
                  "ORDER BY act_symbol,date LIMIT 500")
        dividends = (f"SELECT d.act_symbol,d.ex_date,d.amount,o.close,o.volume FROM dividend AS OF '{revision}' d "
                     f"LEFT JOIN ohlcv AS OF '{revision}' o ON d.act_symbol=o.act_symbol AND d.ex_date=o.date "
                     f"WHERE d.act_symbol IN ({symbols}) AND d.ex_date>'{entry}' AND d.ex_date<='{exit_date}' "
                     "ORDER BY d.act_symbol,d.ex_date LIMIT 500")
        yield f"closes-{index:02d}.json", closes
        yield f"dividends-{index:02d}.json", dividends


def dolt_rows(raw, query):
    page = json.loads(raw)
    if (page["repository_owner"], page["repository_name"], page["query_execution_status"], page["sql_query"]) != (
            "post-no-preference", "stocks", "Success", query):
        raise ValueError("DoltHub returned a different request than the registered one")
    if not isinstance(page["rows"], list) or len(page["rows"]) >= 500:
        raise ValueError("DoltHub returned a full or invalid page, so the requested history is incomplete")
    symbols = json.loads("[" + query.split("act_symbol IN (", 1)[1].split(")", 1)[0] + "]")
    if any(row["act_symbol"] not in symbols for row in page["rows"]):
        raise ValueError("The market response contains a symbol outside its requested batch")
    return page["rows"]


def download(url):
    for attempt in range(3):
        try:
            request = Request(url, headers={"User-Agent": "AmberStocks research@amberstocks.com"})
            with urlopen(request, timeout=35) as response:
                return response.read()
        except OSError as error:
            if attempt == 2 or isinstance(error, HTTPError) and error.code not in (429, 500, 502, 503, 504):
                raise
            sleep(2 ** attempt)


def archive_response(directory, filename, url, check=None):
    path = directory / filename
    exists = path.exists()
    raw = path.read_bytes() if exists else download(url)
    if check is not None:
        check(raw)
    if not exists:
        with path.open("xb") as stream:
            stream.write(raw)
    return {"url": url, "sha256": sha256(raw).hexdigest(), "bytes": len(raw)}


def collect(archive):
    receipt, formation = freeze(archive)
    directory = archive / STUDY / "market"
    directory.mkdir(exist_ok=True)
    requests = [(f"{fund}-terminal.xml", url, None) for fund, url in TERMINAL_FILINGS.items()]
    requests.append(("delisting-discovery.csv", DEAL_SOURCE, None))
    requests.extend((name, DOLT_API + "?" + urlencode({"q": query}, quote_via=quote), query)
                    for name, query in dolt_requests(formation))

    def record(request):
        name, url, sql = request
        return name, archive_response(directory, name, url, (lambda bytes_: dolt_rows(bytes_, sql)) if sql else None)

    with ThreadPoolExecutor(max_workers=4) as pool:
        sources = dict(pool.map(record, requests))
    return {"schemaVersion": 1, "formationSha256": receipt["formationSha256"], "sources": sources}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    args = parser.parse_args()
    print(json.dumps(collect(args.archive), indent=2))
