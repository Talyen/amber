"""Capture public market inputs for the frozen September 2022 to September 2025 trial."""

import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
import gzip
import json
from pathlib import Path
import runpy

HERE = Path(__file__).resolve().parent
COLLECT = runpy.run_path(str(HERE / "valuation-research-company-outcome-market.py"))
SCORE, READ, HASH, CHECKED = (COLLECT[k] for k in ("SCORE", "READ", "HASH", "CHECKED"))
SEC, NASDAQ = COLLECT["SEC"], COLLECT["NASDAQ"]


def capture(registration_path, comparison_path, freeze_path, forecast_path, actions_path, market, ledger, index_cache, fred_cache):
    registration = READ(registration_path)
    comparison = READ(comparison_path)
    freeze = READ(freeze_path)
    registration_sha = HASH(registration_path.read_bytes())
    assert freeze["registrationSha256"] == registration_sha
    forecast = json.loads(CHECKED(forecast_path, freeze["objects"]["forecast.json"]))
    start, end = registration["formation"], registration["terminal"]
    assert (forecast["formation"], forecast["terminal"], forecast["registrationSha256"]) == (start, end, registration_sha)
    assert (comparison["formation"], comparison["terminal"], comparison["horizonYears"]) == (start, end, 3)
    for name, expected in comparison["modelFiles"].items():
        CHECKED(SCORE["RESEARCH"] / name, expected)
    assert datetime.now(timezone.utc) > datetime.fromisoformat(end + "T16:00:00").replace(tzinfo=SCORE["FIVE"]["ZONE"])
    SCORE["check_custody"](ledger, start, end)
    rules = READ(SCORE["PRICE_RULES"])
    action_bytes = CHECKED(actions_path, rules["actionHistorySha256"])
    action_rows = json.loads(gzip.decompress(action_bytes))["rows"]
    previous = {row["securityId"]: row["ticker"] for row in action_rows if row.get("ticker")}
    assert len(previous) == sum(bool(row.get("ticker")) for row in action_rows)
    picked = SCORE["eligible_rows"](forecast, registration)
    candidates = {row["securityId"]: previous[row["securityId"]] for row in picked if row["securityId"] in previous}
    symbol_counts = Counter(candidates.values())
    symbols = {sid: ticker for sid, ticker in candidates.items() if symbol_counts[ticker] == 1}
    market.mkdir(parents=True, exist_ok=True)
    fetcher = COLLECT["PUBLIC"]()
    identity = {"formation": start, "formationRegistrationSha256": registration_sha, "terminal": end, "horizon": 3}
    manifest = {"capture": identity | {"complete": False, "actionHistorySha256": rules["actionHistorySha256"],
                                      "comparisonRegistrationSha256": HASH(comparison_path.read_bytes()),
                                      "forecastSha256": freeze["objects"]["forecast.json"]},
                "symbols": symbols, "sources": {}, "verifiedSplits": [], "form25": {}}
    manifest_path = market / "source-manifest.json"
    if manifest_path.exists():
        previous_manifest = READ(manifest_path)
        assert previous_manifest["capture"] | {"complete": False} == manifest["capture"]
        assert previous_manifest["symbols"] == symbols
        manifest = previous_manifest
    sources = manifest["sources"]

    def save():
        COLLECT["atomic_write"](market / "source-manifest.json", (json.dumps(manifest, indent=2, sort_keys=True) + "\n").encode())

    def keep(name, raw, url):
        COLLECT["atomic_write"](market / name, raw)
        sources[name] = {"url": url, "sha256": HASH(raw)}
        save()

    save()
    source_reg = READ(SCORE["RESEARCH"] / "fair-value-additional-five-year-registration.json")["starts"]["2020-09-30"]
    assert source_reg["terminal"] == end
    for name, spec in source_reg["funds"].items():
        if name in sources:
            assert sources[name]["url"] == spec["url"]
            CHECKED(market / name, sources[name]["sha256"])
        else:
            keep(name, fetcher.get_bytes(spec["url"], True, "*/*"), spec["url"])
    fred = SCORE["FRED_URL"]
    if fred_cache:
        keep("sp500.csv", CHECKED(fred_cache, rules["indexSha256"]), fred)
    else:
        keep("sp500.csv", fetcher.get_bytes(fred, False, "*/*"), fred)
    first = (date.fromisoformat(rules["actionArchiveThrough"]) + timedelta(days=1)).isoformat()
    for name, url in SEC["master_indexes"](first, end):
        cached = index_cache / name
        raw = cached.read_bytes() if cached.is_file() else fetcher.get_bytes(url, True, "*/*")
        keep(name, raw, url)
    through = (date.fromisoformat(end) + timedelta(days=rules["postEndpointNasdaqHeadlineLookaheadDays"])).isoformat()
    for year in range(int(first[:4]), int(through[:4]) + 1):
        name, url = f"nasdaq-{year}.html", f"{NASDAQ['ARCHIVE_URL']}&publish_year={year}"
        keep(name, NASDAQ["collect_alert_index"](year), url)
    notices, _ = SEC["delisting_notices"](market, first, end, {row["issuerId"] for row in picked})
    for url in sorted({url for values in notices.values() for url in values}):
        name = url.rsplit("/", 1)[-1]
        try:
            keep(name, fetcher.get_bytes(url, True, "*/*"), url)
        except Exception as error:
            manifest.setdefault("unavailableForms", {})[url] = type(error).__name__
            continue
        manifest["form25"][url] = sources[name]["sha256"]
        if transfer := rules["exchangeTransfers"].get(url):
            raw = fetcher.get_bytes(transfer["url"], True, "*/*")
            assert HASH(raw) == transfer["sha256"]
            keep(transfer["file"], raw, transfer["url"])
    tickers = sorted(symbols.values())
    with ThreadPoolExecutor(max_workers=4) as pool:
        for ticker, (raw, spec) in zip(tickers, pool.map(lambda item: COLLECT["collect_chart"](fetcher, item, start, end), tickers), strict=True):
            name = ticker + ".json"
            if raw is None:
                sources[name] = spec
            else:
                keep(name, raw, spec["url"])
    manifest["capture"]["complete"] = True
    save()
    return {"formation": start, "terminal": end, "frozenEligible": len(picked), "symbolMappings": len(symbols),
            "dailyHistories": sum("sha256" in sources[ticker + ".json"] for ticker in tickers),
            "sourceManifestSha256": HASH((market / "source-manifest.json").read_bytes())}


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    for name in ("registration", "comparison", "freeze", "forecast", "actions", "market", "ledger", "index_cache"):
        cli.add_argument(name, type=Path)
    cli.add_argument("--fred-cache", type=Path)
    args = cli.parse_args()
    print(json.dumps(capture(args.registration, args.comparison, args.freeze, args.forecast, args.actions,
                             args.market, args.ledger, args.index_cache, args.fred_cache), indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
