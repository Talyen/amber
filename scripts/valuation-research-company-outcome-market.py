"""Collect the registered daily prices and public corporate-action evidence for an outcome."""

import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
import json
from io import BytesIO
from pathlib import Path
import re
import runpy
import tarfile
from tempfile import TemporaryDirectory
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from zipfile import ZipFile

HERE = Path(__file__).resolve().parent
SCORE = runpy.run_path(str(HERE / "valuation-research-broad-december-2021-score.py"))
PUBLIC = runpy.run_path(str(HERE / "valuation-research-company-public-packet.py"))["PublicSources"]
READ, HASH, RESEARCH, SEC, NASDAQ, CHECKED = (SCORE[key] for key in ("READ", "HASH", "RESEARCH", "SEC", "NASDAQ", "CHECKED"))


def atomic_write(path, raw):
    with TemporaryDirectory(prefix=".source-stage-", dir=path.parent) as temporary:
        stage = Path(temporary) / path.name
        stage.write_bytes(raw)
        stage.replace(path)


def symbol_leads(rows, previous, latest):
    company_book = READ(latest)
    known = {(row["issuerId"], row["securityId"]): row["ticker"]
             for row in company_book["companies"] + company_book["withheld"] if row.get("issuerId") and row.get("securityId")}
    candidates = {}
    for row in rows:
        sid, cik = row["securityId"], row["issuerId"]
        ticker = known.get((cik, sid), previous.get(sid))
        if ticker and re.fullmatch(r"[A-Z0-9-]+", ticker):
            candidates[sid] = ticker
    counts = Counter(candidates.values())
    return {sid: ticker for sid, ticker in candidates.items() if counts[ticker] == 1}


def collect_chart(fetcher, ticker, formation, terminal):
    def midnight(day):
        return int(datetime.fromisoformat(day).replace(tzinfo=timezone.utc).timestamp())

    through = (date.fromisoformat(terminal) + timedelta(days=1)).isoformat()
    query = urlencode({"period1": midnight(formation), "period2": midnight(through), "interval": "1d", "events": "div,splits"})
    failures = []
    for host in ("query1.finance.yahoo.com", "query2.finance.yahoo.com"):
        url = f"https://{host}/v8/finance/chart/{ticker}?{query}"
        try:
            raw, chart = fetcher.get(url, False)
            response, = chart["chart"]["result"]
            assert (response["meta"]["symbol"], response["meta"]["currency"]) == (ticker, "USD")
            sessions = {datetime.fromtimestamp(stamp, SCORE["FIVE"]["ZONE"]).date().isoformat() for stamp in response["timestamp"]}
            if formation not in sessions or terminal not in sessions:
                raise ValueError("registered daily session missing")
            return raw, {"url": url, "sha256": HASH(raw)}
        except HTTPError as error:
            failures.append(f"{host}: HTTP {error.code}")
        except (URLError, TimeoutError, ValueError, KeyError, TypeError, AssertionError) as error:
            failures.append(f"{host}: {type(error).__name__}")
    return None, {"failures": failures}


def collect(market, forecast, registration, freeze_path, horizon, ledger, previous_archive, latest_book,
            rehearsal=None, identity_source=None, formation_action_sources=None):
    reg, freeze = READ(registration), READ(freeze_path)
    reg_hash = HASH(registration.read_bytes())
    assert reg_hash == freeze["registrationSha256"]
    spec = SCORE["outcome_spec"](reg, reg_hash, horizon, rehearsal)
    formation, endpoint = reg["formation"], spec["close"]
    now = datetime.now(timezone.utc)
    close = datetime.fromisoformat(endpoint + "T16:00:00").replace(tzinfo=SCORE["FIVE"]["ZONE"])
    if now <= close:
        raise ValueError(f"The registered close on {endpoint} has yet to mature.")
    SCORE["check_custody"](ledger, formation, endpoint)
    book = json.loads(CHECKED(forecast, freeze["objects"]["forecast.json"]))
    assert book["registrationSha256"] == reg_hash and book["formation"] == formation
    rows = SCORE["eligible_rows"](book, reg)
    if reg.get("pastAnchor"):
        identity = reg["priorIdentity"]
        raw = CHECKED(identity_source, identity["sha256"])
        target = market / identity["file"]
        if target.exists():
            CHECKED(target, identity["sha256"])
        else:
            atomic_write(target, raw)
    anchor, _, _ = SCORE["prior_endpoint"](reg, market, endpoint)
    tail_start = (date.fromisoformat(anchor) + timedelta(days=1)).isoformat()
    rules = READ(SCORE["PRICE_RULES"])
    headline_through = (date.fromisoformat(endpoint) + timedelta(days=rules["postEndpointNasdaqHeadlineLookaheadDays"])).isoformat()
    tail_ready = tail_start > endpoint or now.astimezone(SCORE["FIVE"]["ZONE"]).date().isoformat() > headline_through

    with tarfile.open(previous_archive) as package:
        handle = package.extractfile("source-manifest.json")
        assert handle is not None
        previous = json.load(handle)["symbols"]
    path = market / "source-manifest.json"
    identity = {"formation": formation, "formationRegistrationSha256": reg_hash, "terminal": endpoint, "horizon": horizon}
    if path.exists():
        manifest = READ(path)
        assert all(manifest.get("capture", {}).get(key) == value for key, value in identity.items()), "Existing market evidence has different registration metadata."
    else:
        manifest = {"capture": identity | {"previousSymbolsArchiveSha256": HASH(previous_archive.read_bytes()),
                                          "currentIdentityBookSha256": HASH(latest_book.read_bytes())},
                    "symbols": symbol_leads(rows, previous, latest_book), "sources": {}}
    sources, symbols = manifest["sources"], manifest["symbols"]
    fetcher = PUBLIC()

    def save(complete=None):
        if complete is None:
            manifest["capture"].setdefault("complete", False)
        else:
            manifest["capture"]["complete"] = complete
        atomic_write(path, (json.dumps(manifest, indent=2, sort_keys=True) + "\n").encode())

    def keep(name, raw, spec):
        target = market / name
        if target.exists():
            CHECKED(target, spec["sha256"])
        else:
            atomic_write(target, raw)
        sources[name] = spec
        save()

    def download(name, url):
        if name in sources:
            assert sources[name]["url"] == url
            CHECKED(market / name, sources[name]["sha256"])
        else:
            raw = fetcher.get_bytes(url, True, "*/*")
            if name.endswith(".zip"):
                with ZipFile(BytesIO(raw)) as archive:
                    archive.getinfo("master.idx")
            keep(name, raw, {"url": url, "sha256": HASH(raw)})

    save()
    windows = []
    if origin := reg.get("originActionCoverage"):
        windows.append((origin["screenFrom"], origin["screenThrough"], origin["screenThrough"]))
    if tail_start <= endpoint and tail_ready:
        windows.append((tail_start, endpoint, headline_through))
    for first, through, headlines in windows:
        for name, url in SEC["master_indexes"](first, through):
            download(name, url)
        for year in range(int(first[:4]), int(headlines[:4]) + 1):
            name, url = f"nasdaq-{year}.html", f"{NASDAQ['ARCHIVE_URL']}&publish_year={year}"
            if name in sources:
                assert sources[name]["url"] == url
                raw = CHECKED(market / name, sources[name]["sha256"])
                NASDAQ["alert_index"](raw, year)
            else:
                raw = NASDAQ["collect_alert_index"](year)
                keep(name, raw, {"url": url, "contentUrl": NASDAQ["ARCHIVE_RPC_URL"], "sha256": HASH(raw)})

    if tail_start <= endpoint and tail_ready:
        if registered_splits := reg.get("formationActionSplits"):
            with tarfile.open(formation_action_sources) as archive:
                for notice in registered_splits:
                    split, source = notice["split"], notice["source"]
                    name = split["file"]
                    assert Path(name).name == name
                    handle = archive.extractfile(name)
                    assert handle is not None
                    raw = handle.read()
                    assert HASH(raw) == source["sha256"]
                    keep(name, raw, source)
                    verified = manifest.setdefault("verifiedSplits", [])
                    if split not in verified:
                        verified.append(split)
        notices, _ = SEC["delisting_notices"](market, tail_start, endpoint, {row["issuerId"] for row in rows})
        form25 = manifest.setdefault("form25", {})
        unavailable = manifest.setdefault("unavailableForms", {})
        for url in sorted({url for urls in notices.values() for url in urls}):
            assert re.fullmatch(r"https://www\.sec\.gov/Archives/edgar/data/\d+/(?:\d{18}|\d{10}-\d{2}-\d{6})\.txt", url)
            name = url.rsplit("/", 1)[-1]
            try:
                download(name, url)
                if transfer := rules["exchangeTransfers"].get(url):
                    download(transfer["file"], transfer["url"])
                    assert sources[transfer["file"]]["sha256"] == transfer["sha256"]
            except (URLError, TimeoutError) as error:
                form25.pop(url, None)
                unavailable[url] = f"HTTP {error.code}" if isinstance(error, HTTPError) else type(error).__name__
                continue
            unavailable.pop(url, None)
            form25[url] = sources[name]["sha256"]

    charts = sorted(symbols.values())
    todo = []
    for ticker in charts:
        name = f"{ticker}.json"
        if name in sources and "sha256" in sources[name]:
            CHECKED(market / name, sources[name]["sha256"])
        else:
            todo.append(ticker)
    with ThreadPoolExecutor(max_workers=4) as pool:
        for ticker, (raw, spec) in zip(todo, pool.map(lambda ticker: collect_chart(fetcher, ticker, formation, endpoint), todo), strict=True):
            name = f"{ticker}.json"
            if raw is None:
                sources[name] = spec
            else:
                keep(name, raw, spec)
    save(complete=tail_ready)
    return {"formation": formation, "terminal": endpoint, "eligibleBeforeHealthScreen": len(rows),
            "dailyHistories": sum("sha256" in sources[f"{ticker}.json"] for ticker in charts),
            "missingDailyHistories": [ticker for ticker in charts if "failures" in sources[f"{ticker}.json"]],
            "unresolvedSymbolCount": len(rows) - len(symbols), "sourceManifestSha256": HASH(path.read_bytes()),
            "unavailableCorporateActionFilings": manifest.get("unavailableForms", {}),
            "corporateActionHeadlinesPendingThrough": None if tail_ready else headline_through}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("horizon", type=int)
    for name in ("market", "forecast", "registration", "freeze", "ledger", "previous_archive", "latest_book"):
        cli.add_argument(name, type=Path)
    cli.add_argument("--rehearsal", type=Path)
    cli.add_argument("--identity-source", type=Path)
    cli.add_argument("--formation-action-sources", type=Path)
    args = cli.parse_args()
    print(json.dumps(collect(args.market, args.forecast, args.registration, args.freeze, args.horizon, args.ledger,
                             args.previous_archive, args.latest_book, args.rehearsal, args.identity_source,
                             args.formation_action_sources), indent=2))
