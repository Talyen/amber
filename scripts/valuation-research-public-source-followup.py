"""Audit public source samples against the frozen early-close rehearsal."""

import argparse
import hashlib
import json
import math
import re
from collections import Counter, defaultdict
from decimal import Decimal, ROUND_HALF_UP
from pathlib import Path

import duckdb

SESSION = "2026-11-27"
DEMO = "wrds-demo-form.html"
MANIFEST = "listing-manifest.json"
LISTINGS = "sec_company_tickers_exchange.jsonl"
PRICES = "stock-daily-2026-11-27.parquet"
VERIFIED_VENUES = ("NYSE", "NASDAQ")
NY = "cta-primary-close-and-liquidity-verified"
NA = "official-close-and-display-volume"


def checksum(raw):
    return hashlib.sha256(raw).hexdigest()


def pinned_rows(root, kind, field, decision=None):
    receipt = (root / (kind + "-intake.json")).read_bytes()
    raw = (root / (kind + "-ledger.json")).read_bytes()
    declaration = json.loads(receipt)
    assert checksum(raw) == declaration[field], kind
    if decision:
        assert declaration["decision"] == decision, kind
    return json.loads(raw), declaration["decision"], checksum(receipt)


def price_screen(path, same_session):
    rows = duckdb.execute(
        """SELECT date::VARCHAR, symbol, asset_type, close, volume FROM read_parquet(?)""",
        [str(path)],
    ).fetchall()
    assert rows and {row[0] for row in rows} == {SESSION}
    market = defaultdict(list)
    for _, symbol, asset, close, volume in rows:
        if (
            asset == "Stock"
            and close is not None and math.isfinite(close) and close > 0
            and volume is not None and math.isfinite(volume) and volume > 0
        ):
            market[symbol].append(Decimal(str(close)))
    nearest = Decimal("0.01")

    def compare(row):
        prices = market.get(row["ticker"], [])
        if not prices:
            return "missing"
        if len(prices) > 1:
            return "ambiguous"
        reference = Decimal(str(row["quote"]["close"]))
        close = prices[0]
        return "agreesToCent" if close.quantize(nearest, rounding=ROUND_HALF_UP) == (
            reference.quantize(nearest, rounding=ROUND_HALF_UP)
        ) else "differentToCent"

    return {
        "basis": "Split-adjusted daily quote corroboration by ticker on one early-close session.",
        "allSampleRows": len(rows),
        "positiveVolumeStockSymbols": len(market),
        "byPrimaryVenue": {
            exchange: {"pinnedOfficialCloses": len(quotes), **Counter(map(compare, quotes))}
            for exchange, quotes in same_session.items()
        },
        "limitations": "Ticker-only bars do not establish class identity, actual delisting consideration or cash receipt. The full historical archive is outside the free sample.",
    }


def listing_screen(manifest, raw, screened):
    [file] = [f for f in manifest["files"] if f["name"] == LISTINGS]
    assert checksum(raw) == file["sha256"]
    assert manifest["reconstructable_from_by_source"]["sec_company_tickers_exchange"] <= SESSION
    rows = [json.loads(line) for line in raw.decode().splitlines()]
    assert len(rows) == file["rows"]
    active = defaultdict(set)
    for row in rows:
        if row["valid_from"] <= SESSION and (row["valid_to"] is None or SESSION < row["valid_to"]):
            venue = (row["exchange"] or "").upper()
            active[row["ticker"]].add((str(row["cik"]).zfill(10), venue))
    coverage = Counter()
    for row in screened:
        [exchange] = row["filedVenues"]
        assert exchange in VERIFIED_VENUES
        identities = active.get(row["ticker"])
        if not identities:
            coverage["missingTicker"] += 1
        elif identities == {(row["cik"], exchange)}:
            coverage["exactIssuerAndVenue"] += 1
        elif (row["cik"], exchange) in identities:
            coverage["ambiguousTicker"] += 1
        else:
            coverage["differentIssuerOrVenue"] += 1
    return {
        "directory": "SEC exchange directory reconstructed from an archived event history.",
        "archiveCoverageStarts": manifest["reconstructable_from_by_source"]["sec_company_tickers_exchange"],
        "manifestGeneratedAt": manifest["generated_at_utc"],
        "activeListingsOnSession": sum(len(tuples) for tuples in active.values()),
        "checkedSingleClassFilingMarks": len(screened),
        **coverage,
        "limitations": "The archive replays an SEC directory. It corroborates mapping and cannot supply class-level payoff or cash settlement evidence.",
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("sources", type=Path)
    parser.add_argument("reference", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    pins = json.loads((args.sources / "source-receipts.json").read_bytes())
    assert set(pins) == {DEMO, MANIFEST, LISTINGS, PRICES}
    data = {key: (args.sources / key).read_bytes() for key in pins}
    for key, raw in data.items():
        assert checksum(raw) == pins[key]["sha256"] and len(raw) == pins[key]["bytes"], key

    shares, decision, shares_pin = pinned_rows(args.reference, "share", "outputLedgerSha256")
    cta, _, cta_pin = pinned_rows(args.reference, "cta", "quoteLedgerSha256", decision)
    nasdaq, _, nasdaq_pin = pinned_rows(args.reference, "nasdaq-official", "quoteLedgerSha256", decision)
    assert decision["date"] == SESSION
    common = [row for row in shares if row["status"] == "verified-single-class-cover"]
    assert len({row["securityId"] for row in common}) == len(common)
    earliest, latest = [
        re.search(r'JSdateVariables\["' + kind + r'_date"\]\.push\(\'(\d{4}-\d{2}-\d{2})\'\)', data[DEMO].decode())[1]
        for kind in ("start", "end")
    ]
    result = {
        "schemaVersion": 1,
        "scope": "No-cost historical market-source follow-up and one-session corroboration.",
        "referenceSession": decision,
        "referenceReceiptSha256": {"shares": shares_pin, "cta": cta_pin, "nasdaq": nasdaq_pin},
        "sourceFiles": pins,
        "publicCrspMonthlyDemo": {"earliestDate": earliest, "latestDate": latest, "coversRegisteredPilotExit": latest >= "2025-06-30"},
        "openListingArchive": listing_screen(json.loads(data[MANIFEST]), data[LISTINGS], common),
        "publicDailyBarSample": price_screen(args.sources / PRICES, {
            "NYSE": [row for row in cta if row["status"] == NY],
            "NASDAQ": [row for row in nasdaq if row["status"] == NA],
        }),
        "qualificationChanged": False,
        "gate": "No tested source provided verified shareholder cash receipts or a complete historical payoff path. Keep the registered historical expansion gate.",
    }
    with args.output.open("x") as f:
        json.dump(result, f, indent=2)
        f.write("\n")


if __name__ == "__main__":
    main()
