"""Replay public exchange event coverage for the frozen June 2020 portfolios."""

import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from hashlib import sha256
from html import unescape
import json
from pathlib import Path
import re
import runpy
from urllib.parse import urlencode


HERE = Path(__file__).parent
MARKET = runpy.run_path(str(HERE / "valuation-research-historical-market-sources.py"))
DIVIDENDS = runpy.run_path(str(HERE / "valuation-research-public-dividend-prices.py"))
NASDAQ = "https://www.nasdaqtrader.com/Trader.aspx?"
INTRADAY_CATALOG = ("https://huggingface.co/datasets/Garyliuwen/historical-market-data/resolve/"
                    "6c420dec911556c7fd6eb06ec4aa1dd0eb0ecd0e/README.md")
INTRADAY_CATALOG_SHA256 = "52ddad80a8c4a732292fa612a2f79a28ce724d658e5b572f6c96721f8cd443ab"
STATUS = "nasdaq-security-status-updates"
EXCEPTIONS = "nasdaq-ex-date"
HEADERS = {
    STATUS: ("Effective Date", "Symbol", "Company Name", "Issue Event", "Downgrade Reason",
             "Old Financial Status", "New Financial Status"),
    EXCEPTIONS: ("Issue Symbol", "Issuer Name", "Ex Date", "Record Date", "Pay Date"),
}


def nasdaq_rows(raw, columns):
    html = raw.decode("utf-8-sig")
    for table in re.findall(r"<table\b[^>]*>(.*?)</table>", html, flags=re.S):
        header = tuple(re.findall(r"<th\b[^>]*>([^<]*)</th>", table))
        if header == columns:
            rows = [tuple(unescape(value).strip() for value in re.findall(r"<td>([^<]*)</td>", row))
                    for row in re.findall(r"<tr\b[^>]*>(.*?)</tr>", table, flags=re.S)[1:]]
            if any(len(row) != len(columns) for row in rows):
                raise ValueError(f"Nasdaq returned unexpected cells for {columns}")
            return rows
    if "No results found" in html:
        return []
    raise ValueError(f"Nasdaq did not return the expected table for {columns}")


def nasdaq_history(directory, kind, first, last, collect):
    columns = HEADERS[kind]
    query = {"id": kind, "from": date.fromisoformat(first).strftime("%m/%d/%Y"),
             "to": date.fromisoformat(last).strftime("%m/%d/%Y")}

    def read(page):
        name = f"{kind}-{page:03}.html"
        path = directory / name
        url = NASDAQ + urlencode({**query, "page": page})
        if collect:
            MARKET["archive_response"](directory, name, url, lambda raw: nasdaq_rows(raw, columns))
        raw = path.read_bytes()
        links = re.findall(rb'href="/Trader.aspx\?' + re.escape(urlencode(query).encode()) + rb'&page=(\d+)"', raw)
        return nasdaq_rows(raw, columns), {"url": url, "sha256": sha256(raw).hexdigest()}, max(map(int, links), default=1)

    beginning = read(1)
    pages = beginning[2]
    with ThreadPoolExecutor(max_workers=4) as pool:
        history = [beginning, *pool.map(read, range(2, pages + 1))]
    if (any(len(rows) != 50 or page_count != pages for rows, _, page_count in history[:-1]) or
            pages > 1 and not 0 < len(history[-1][0]) <= 50):
        raise ValueError(f"Pagination changed or {kind} returned an incomplete page")
    if len({tuple(rows) for rows, _, _ in history}) != pages:
        raise ValueError(f"{kind} repeated an entire page")
    rows = [row for page, _, _ in history for row in page]
    distinct_rows = list(dict.fromkeys(rows))
    pins = [source for _, source, _ in history]
    return distinct_rows, {"pages": pages, "deliveredRows": len(rows), "distinctRows": len(distinct_rows),
                  "pageManifestSha256": sha256(json.dumps(pins, sort_keys=True).encode()).hexdigest()}


def summarize(events, sizes):
    return {
        "matchedRows": len(events),
        "tickersBySize": dict(Counter(sizes[ticker] for ticker in {ticker for ticker, _ in events})),
        "rowsByType": dict(Counter(kind for _, kind in events)),
    }


def nyse_history(directory, first, last, collect):
    # The long-range NYSE query repeats rows across pages. Request nonoverlapping half-years.
    windows = [(max(first, f"{year}-{start}"), min(last, f"{year}-{end}"))
               for year in range(int(first[:4]), int(last[:4]) + 1)
               for start, end in (("01-01", "06-30"), ("07-01", "12-31"))]

    def read(window):
        start, end = window
        path = directory / ("nyse-" + start)
        if collect:
            path.mkdir(exist_ok=True, mode=0o700)
        return DIVIDENDS["read_exceptions"](path, start, end, collect)

    with ThreadPoolExecutor(max_workers=4) as pool:
        history = list(pool.map(read, (window for window in windows if window[0] <= window[1])))
    rows = sorted({row for events, _ in history for row in events}, key=str)
    return rows, {"rows": len(rows), "pages": [source for _, pages in history for source in pages]}


def remaining_combined_gaps(formation, coverage, missing, leads,
                            scenario="assume every exchange ticker lead yields a verified finite payoff bound"):
    portfolios = {**formation["portfolios"],
                  **{name + "-rank-weighted": row for name, row in formation["rankWeights"].items()}}
    weights = {name: {row["securityId"]: row["weight"] for row in portfolio["intended"]}
               for name, portfolio in portfolios.items()}
    endpoints = []
    for comparison in coverage["comparisons"]:
        left_name, right_name = comparison["name"].split("-versus-")
        if not left_name.startswith(("combined-", "neutral-combined-")):
            continue
        left, right = weights[left_name], weights[right_name]
        for endpoint, overweight, underweight in (("lower", right, left), ("upper", left, right)):
            blocked = {security for security, weight in overweight.items()
                       if security in missing and weight > underweight.get(security, 0)}
            if len(blocked) != comparison[endpoint]["missingPayoffBounds"]:
                raise ValueError("Combined endpoint counts differ from the frozen evidence gap replay")
            endpoints.append(len(blocked - leads))
    if len(endpoints) != 2 * coverage["summaries"]["combined"]["comparisons"]:
        raise ValueError("Combined evidence gap report has incomplete comparisons")
    return {"scenario": scenario,
            "endpoints": len(endpoints), "finiteEndpoints": endpoints.count(0),
            "fewestRemainingBoundsForACombinedEndpoint": min(endpoints)}


def replay(archive, dispositions_path, collect, intraday_catalog=None):
    freeze, formation = MARKET["freeze"](archive)
    directory = archive / MARKET["STUDY"] / "exchange-event-coverage"
    if collect:
        directory.mkdir(exist_ok=True, mode=0o700)
    first = formation["policy"]["scheduledEntryAt"][:10]
    last = formation["policy"]["portfolioExitAt"][:10]
    disposition_bytes = dispositions_path.read_bytes()
    coverage = json.loads(disposition_bytes)
    by_id = {row["securityId"]: row for row in coverage["positions"]}
    if (coverage["formationSha256"] != freeze["formationSha256"] or
            coverage["holdingPeriod"] != {"first": first, "last": last} or
            len(by_id) != len(coverage["positions"]) or len(by_id) != len(formation["securities"])):
        raise ValueError("Payoff coverage differs from the frozen portfolio window")
    sizes, security_by_ticker, missing = {}, {}, set()
    for row in formation["securities"]:
        disposition = by_id[row["securityId"]]
        if any(disposition[key] != row[key] for key in ("size", "issuerId")):
            raise ValueError("Payoff coverage differs from the frozen security class")
        sizes[row["ticker"]] = row["size"]
        security_by_ticker[row["ticker"]] = row["securityId"]
        if disposition["status"] == "unbounded":
            missing.add(row["ticker"])

    status, status_source = nasdaq_history(directory, STATUS, first, last, collect)
    ex_date, ex_source = nasdaq_history(directory, EXCEPTIONS, first, last, collect)
    if (not all(first <= day <= last for day, *_ in status) or
            not all(any(first <= day <= last for day in (record, ex)) for _, _, ex, record, _ in ex_date)):
        raise ValueError("Nasdaq returned an event outside the frozen portfolio window")
    nyse_exceptions, nyse_sources = nyse_history(directory, first, last, collect)
    groups = {
        "nasdaqSecurityStatus": [(ticker, kind) for _, ticker, _, kind, *_ in status],
        "nasdaqExDate": [(ticker, "with-ex-date" if ex else "unset-ex-date") for ticker, _, ex, _, _ in ex_date],
        "nyseExDate": [(ticker, "cancelled" if cancelled else "with-ex-date" if ex else "unset-ex-date")
                       for ticker, _, ex, _, cancelled in nyse_exceptions],
    }
    matched = {name: [row for row in events if row[0] in sizes] for name, events in groups.items()}
    leads = {ticker for events in matched.values() for ticker, _ in events if ticker in missing}
    gaps_bytes = (MARKET["RESEARCH"] / f"{MARKET['STUDY']}-five-year-evidence-gaps.json").read_bytes()
    gaps = json.loads(gaps_bytes)
    if (gaps["formationSha256"] != freeze["formationSha256"] or
            gaps["distinctMissingPayoffBoundsAcrossAllComparisons"] != len(missing)):
        raise ValueError("Payoff dispositions differ from the replayed evidence gaps")
    missing_ids = {security_by_ticker[ticker] for ticker in missing}
    if intraday_catalog:
        catalog_bytes = intraday_catalog.read_bytes()
        catalog_digest = sha256(catalog_bytes).hexdigest()
        if catalog_digest != INTRADAY_CATALOG_SHA256:
            raise ValueError("The archived intraday catalog differs from the pinned public revision")
        symbols = {symbol.decode("ascii") for symbol in
                   re.findall(rb"data/stocks/1m/[^/]+/([^/\s]+)\.parquet", catalog_bytes)}
        intraday_leads = missing & symbols
        union = intraday_leads | leads
        return {
            "schemaVersion": 1,
            "scope": "public ticker discovery on frozen holdings; dates, class and payoff require verification",
            "formationSha256": freeze["formationSha256"],
            "payoffDispositionsSha256": sha256(disposition_bytes).hexdigest(),
            "fiveYearEvidenceGapsSha256": sha256(gaps_bytes).hexdigest(),
            "holdingPeriod": coverage["holdingPeriod"],
            "catalog": {"url": INTRADAY_CATALOG, "sha256": catalog_digest, "tickers": len(symbols)},
            "unboundedPayoffs": len(missing_ids),
            "intradayTickerLeadsBySize": dict(Counter(sizes[ticker] for ticker in intraday_leads)),
            "exchangeTickerLeads": len(leads),
            "incrementalExchangeTickerLeads": len(leads - intraday_leads),
            "combinedTickerLeadsBySize": dict(Counter(sizes[ticker] for ticker in union)),
            "combinedEndpointSensitivity": remaining_combined_gaps(
                formation, gaps, missing_ids, {security_by_ticker[ticker] for ticker in union},
                "assume every intraday catalog or exchange ticker lead yields a verified finite payoff bound",
            ),
        }
    combined = remaining_combined_gaps(formation, gaps, missing_ids,
                                       {security_by_ticker[ticker] for ticker in leads})
    return {
        "schemaVersion": 1,
        "scope": "published exchange event leads joined to frozen tickers; historical class and payoff still require verification",
        "formationSha256": freeze["formationSha256"],
        "payoffDispositionsSha256": sha256(disposition_bytes).hexdigest(),
        "fiveYearEvidenceGapsSha256": sha256(gaps_bytes).hexdigest(),
        "holdingPeriod": coverage["holdingPeriod"],
        "earliestNasdaqEffectiveDate": min(row[0] for row in status),
        "earliestNasdaqRecordDate": min(record for _, _, _, record, _ in ex_date if record),
        "sources": {"nasdaqSecurityStatus": status_source, "nasdaqExDate": ex_source,
                    "nyseExDate": nyse_sources},
        "unboundedPayoffs": len(missing),
        "distinctUnboundedPayoffsWithAnyTickerLead": len(leads),
        "combinedEndpointSensitivity": combined,
        "matchedFrozenTickers": {name: summarize(rows, sizes) for name, rows in matched.items()},
        "matchedUnboundedTickers": {name: summarize([row for row in rows if row[0] in missing], sizes)
                                    for name, rows in matched.items()},
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("payoff_dispositions", type=Path)
    parser.add_argument("--collect", action="store_true")
    parser.add_argument("--intraday-catalog", type=Path)
    args = parser.parse_args()
    print(json.dumps(replay(args.archive, args.payoff_dispositions, args.collect, args.intraday_catalog),
                     indent=2, sort_keys=True))
