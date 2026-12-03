"""Build a new formation-only 2023 source directory without changing its recorded predecessor."""
import argparse
from datetime import datetime
import gzip
import hashlib
import json
from pathlib import Path
import re

from valuation_research_share_cover import verify_share_cover


def digest(data):
    return hashlib.sha256(data).hexdigest()


def checked(path, expected):
    raw = path.read_bytes()
    if digest(raw) != expected:
        raise ValueError(f"Digest mismatch: {path}")
    return raw


def encoded(data):
    return (json.dumps(data, indent=2) + "\n").encode()


def build(source, revised_path, revised_sha, covers, cover_sha, output):
    root = Path(__file__).resolve().parents[1]
    prior = json.loads((root / "research/valuation/largecap-operating-2023q3-freeze.json").read_bytes())
    roster_meta = json.loads((root / "research/valuation/largecap-operating-2023q3-roster.json").read_bytes())
    roster = checked(source / "roster.json", roster_meta["rosterSha256"])
    formation = checked(source / "formation-intake.json", prior["sources"]["rosterReceiptSha256"])
    report_raw = checked(source / "financial-report.json", prior["sources"]["financialReceiptSha256"])
    report = json.loads(report_raw)
    assert report["rosterReceiptSha256"] == digest(formation)
    original = checked(source / "financial-ledger.json", report["outputLedgerSha256"])
    share_intake = json.loads(checked(source / "share-intake.json", prior["sources"]["shareReceiptSha256"]))
    original_shares = checked(source / "share-ledger.json", share_intake["outputLedgerSha256"])
    assert share_intake["inputLedgerSha256"] == digest(original)
    revised_raw = checked(revised_path, revised_sha)
    cover_raw = checked(covers / "share-ledger-v2.json", cover_sha)
    old_rows, new_rows, cover_rows = map(json.loads, (original, revised_raw, cover_raw))
    by_id = {row["securityId"]: row for row in new_rows}
    assert len(by_id) == len(new_rows) == len(old_rows)
    new_covers = {row["securityId"]: row for row in cover_rows}
    assert len(new_covers) == len(cover_rows) and new_covers
    cutoff = datetime.fromisoformat(report["decision"]["closeAt"].replace("Z", "+00:00"))
    for security_id, cover in new_covers.items():
        row = by_id[security_id]
        assert row["evidence"]["status"] == "financially-ready" and cover["status"] == "verified-single-class-cover"
        filing = row["evidence"]["inputs"]["filing"]
        assert datetime.fromisoformat(filing["acceptedAt"].replace("Z", "+00:00")) < cutoff
        assert cover["cik"] == row["cik"] and cover["ticker"] == row["ticker"] and cover["accession"] == filing["accession"]
        assert cover["source"] == re.sub(r"\.html?$", "_htm.xml", filing["source"], flags=re.I)
        path = covers / "prospective-filed-covers" / f'{row["cik"]}-{filing["accession"]}.xml.gz'
        raw = gzip.decompress(path.read_bytes())
        assert digest(raw) == cover["sha256"]
        status, period, symbols, venues, shares = verify_share_cover(
            raw, row["cik"], filing["periodEnd"], filing["acceptedAt"], row["ticker"], row["exchange"],
            exact_date=True, allow_ancillary_debt=True)
        assert status == cover["status"] and period == cover["exactPeriodEnd"]
        assert symbols == cover["filedSymbols"] and venues == cover["filedVenues"] and [list(x) for x in shares] == cover["shareRecords"]
        diluted = row["evidence"]["inputs"]["annuals"][-1]["dilutedShares"] * 1_000_000
        assert 2 / 3 <= diluted / shares[0][1] <= 1.5
    merged = []
    for row in old_rows:
        if row["securityId"] in new_covers:
            assert row["evidence"]["status"] == "incomplete-exact-fiscal-history"
            merged.append(by_id[row["securityId"]])
        else:
            merged.append(row)
    old_share_rows = json.loads(original_shares)
    assert not ({row["securityId"] for row in old_share_rows} & set(new_covers))
    ledger = encoded(merged)
    shares = encoded(old_share_rows + cover_rows)
    report.update(outputLedgerSha256=digest(ledger), scope="Formation-only; preserve original decisions and add verified v2 cases",
                  legacyFinancialLedgerSha256=digest(original), versionedReplayLedgerSha256=digest(revised_raw),
                  additionalCoverLedgerSha256=digest(cover_raw))
    new_report = encoded(report)
    share_report = encoded({"schemaVersion": 1, "scope": "Formation-only single common plus nonconvertible debt",
        "decision": report["decision"], "financialReceiptSha256": digest(new_report), "inputLedgerSha256": digest(ledger),
        "outputLedgerSha256": digest(shares), "legacyShareLedgerSha256": digest(original_shares),
        "additionalCoverLedgerSha256": digest(cover_raw)})
    output.mkdir()
    for name, raw in (("roster.json", roster), ("formation-intake.json", formation), ("financial-ledger.json", ledger),
                      ("financial-report.json", new_report), ("share-ledger.json", shares), ("share-intake.json", share_report)):
        (output / name).write_bytes(raw)
    return {"formationRows": len(merged), "additionalVerifiedCovers": len(new_covers), "financialLedgerSha256": digest(ledger),
            "shareLedgerSha256": digest(shares), "financialReportSha256": digest(new_report)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("revised_ledger", type=Path)
    parser.add_argument("revised_sha")
    parser.add_argument("covers", type=Path)
    parser.add_argument("cover_sha")
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.source, args.revised_ledger, args.revised_sha, args.covers, args.cover_sha, args.output), indent=2))
