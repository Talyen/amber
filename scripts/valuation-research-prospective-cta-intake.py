"""Screen public primary-listing prices against the prepared shadow roster."""

import argparse
from collections import Counter
from decimal import Decimal
from email.utils import parsedate_to_datetime
from datetime import date, datetime
import gzip
import hashlib
import json
from pathlib import Path
import runpy


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def verify_quotes(sources, output):
    share_receipt_bytes = (sources / "share-intake.json").read_bytes()
    share_receipt = json.loads(share_receipt_bytes)
    raw_shares = (sources / "share-ledger.json").read_bytes()
    assert digest(raw_shares) == share_receipt["outputLedgerSha256"]
    day = date.fromisoformat(share_receipt["decision"]["date"]).isoformat()
    compact_date = day.replace("-", "")
    file = sources / f"{compact_date}.csv.gz"
    url = f"https://ftp.nyse.com/cts_summary_files/CTA.Summary.EODSUM.{compact_date}.csv"
    raw = gzip.decompress(file.read_bytes())
    pin = sources / f"{compact_date}.cta-source.json"
    source = {"url": url, "sha256": digest(raw), "uncompressedBytes": len(raw)}
    if pin.exists():
        delivered_bytes = pin.read_bytes()
        delivered = json.loads(delivered_bytes)
        assert all(delivered[key] == value for key, value in source.items())
        close = datetime.fromisoformat(share_receipt["decision"]["closeAt"].replace("Z", "+00:00"))
        release = parsedate_to_datetime(delivered["sourceLastModified"])
        observed = datetime.fromisoformat(delivered["observedAt"])
        assert close < release <= observed
        source["deliverySha256"] = digest(delivered_bytes)
    elif day == "2026-11-30":
        assert len(raw) == 51_506_494 and digest(raw) == "f5b7d973f25312dbd47fd6df5ebae2ce553a10adc88d2fd5f10f5137abee8786"
    else:
        raise ValueError("The exact-session CTA source receipt is required.")

    cta = runpy.run_path(str(Path(__file__).with_name("valuation-research-cta-price-screen.py")))
    consolidated, participants = cta["read_summaries"](raw, day)
    minimum_notional = Decimal(0 if "formationDecision" in share_receipt else 1_000_000)
    rows = []
    for row in json.loads(raw_shares):
        if row["status"] != "verified-single-class-cover":
            continue
        ticker = row["ticker"]
        venue, = row["filedVenues"]
        comparison, evidence = cta["compare"](ticker, None, consolidated, participants)
        status = "no-corroborated-cta-primary-close"
        quote = None
        if venue == "NASDAQ":
            status = "nasdaq-requires-tape-c-evidence"
        elif comparison == "primary-participant-close" and evidence["listingVenue"] == venue:
            price, = map(Decimal, evidence["primaryParticipantLast"])
            volume = min(Decimal(print_row["totalVolume"]) for print_row in consolidated[ticker])
            notional = volume * price
            status = "cta-primary-close-and-liquidity-verified" if notional >= minimum_notional else "below-liquidity-floor"
            quote = {"close": str(price), "minimumReportedVolume": str(volume), "minimumNotionalUsd": str(notional), "venue": venue}
        rows.append({key: row[key] for key in ("size", "securityId", "ticker", "cik")} | {"status": status, "quote": quote})

    raw_rows = (json.dumps(rows, indent=2) + "\n").encode()
    with output.open("xb") as file:
        file.write(raw_rows)
    return {
        "schemaVersion": 1, "scope": "Previous-session quote feasibility for the prospective public-equity roster.",
        "decision": share_receipt["decision"],
        "source": source,
        "shareReceiptSha256": digest(share_receipt_bytes), "quoteLedgerSha256": digest(raw_rows),
        "minimumDailyNotionalUsd": int(minimum_notional),
        "coverage": {
            size: dict(sorted(Counter(row["status"] for row in rows if row["size"] == size).items()))
            for size in ("large", "mid", "small") if size != "large" or any(row["size"] == size for row in rows)
        },
        "limit": "This is Tape A and B close and liquidity evidence. Independent corporate-action and share-continuity checks are required for a model freeze.",
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sources", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    print(json.dumps(verify_quotes(args.sources, args.output), indent=2))
