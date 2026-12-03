"""Check free bulk price coverage against already observed original-share cases."""

import argparse
from collections import defaultdict
from decimal import Decimal
from hashlib import sha256
import json
from math import prod
from pathlib import Path
from zipfile import ZipFile

RESEARCH = Path(__file__).resolve().parents[1] / "research" / "valuation"
REGISTRATION = RESEARCH / "fair-value-bulk-wiki-coverage-registration.json"
RECEIPT = RESEARCH / "fair-value-bulk-wiki-coverage-receipt.json"


def checked_studies(registration):
    selected = {}
    for spec in registration["studies"]:
        raw = (RESEARCH / spec["file"]).read_bytes()
        assert sha256(raw).hexdigest() == spec["sha256"]
        source = json.loads(raw)
        start, end = spec["formation"], spec["terminal"]
        assert (source["formation"], source["terminal"]) == (start, end)
        assert end < "2010-12-31"
        cases = source.get("companyEvidence") or source["cases"]
        for case in cases:
            ticker = case["ticker"]
            assert ticker and (ticker, start, end) not in selected
            selected[ticker, start, end] = case.get("terminalOriginalSharePrice", case.get("observedPrice"))
    return selected


def bulk_extract(path, registration, studies):
    source = registration["source"]
    with path.open("rb") as stream:
        digest = sha256()
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    assert digest.hexdigest() == source["sha256"]
    by_ticker = defaultdict(list)
    for ticker, start, end in studies:
        by_ticker[ticker.encode()].append((start.encode(), end.encode()))
    found = {}
    with ZipFile(path) as archive:
        member, = archive.infolist()
        assert (member.filename, member.file_size) == (source["member"], source["memberBytes"])
        with archive.open(member) as stream:
            assert stream.readline().strip().split(b",")[:9] == [
                b"ticker", b"date", b"open", b"high", b"low", b"close", b"volume", b"ex-dividend", b"split_ratio"]
            for line in stream:
                ticker, separator, fields = line.partition(b",")
                intervals = by_ticker.get(ticker)
                if not separator or not intervals:
                    continue
                session, _, remainder = fields.partition(b",")
                relevant_intervals = [(start, end) for start, end in intervals if start <= session <= end]
                if not relevant_intervals:
                    continue
                columns = remainder.split(b",", 7)
                close, volume, split = columns[3], columns[4], Decimal(columns[6].decode())
                if split != 1 or any(session in interval for interval in relevant_intervals):
                    key = (ticker.decode(), session.decode())
                    assert key not in found, key
                    found[key] = {"ticker": key[0], "session": key[1], "close": close.decode(),
                                  "volume": volume.decode(), "split": str(split)}
    return list(sorted(found.values(), key=lambda item: (item["ticker"], item["session"])))


def compare(studies, observed, tolerance):
    quotes = {(row["ticker"], row["session"]): row for row in observed}
    assert len(quotes) == len(observed)
    by_symbol = defaultdict(list)
    for (ticker, day), quote in quotes.items():
        factor = Decimal(quote["split"])
        assert factor.is_finite() and factor > 0
        if factor != 1:
            by_symbol[ticker].append((day, factor))
    rows = []
    for (ticker, start, end), reference in studies.items():
        first, last = (quotes.get((ticker, session)) for session in (start, end))
        prices = [Decimal(quote["close"]) if quote and Decimal(quote["volume"]) > 0 else None for quote in (first, last)]
        factor = prod(split for session, split in by_symbol[ticker] if start < session <= end)
        both = all(price is not None and price > 0 for price in prices)
        price = prices[1] * factor if both else None
        difference = abs(price - Decimal(str(reference))) if price is not None and reference is not None else None
        rows.append({"ticker": ticker, "formation": start, "terminal": end, "bothSessions": both,
                     "originalPrice": reference, "wikiPriceInFormationShares": str(price) if price is not None else None,
                     "absolutePriceDifferenceUsd": str(difference) if difference is not None else None,
                     "withinTolerance": difference <= tolerance if difference is not None else None})
    return rows


def counts(rows):
    both = sum(row["bothSessions"] for row in rows)
    chart_only = sum(row["bothSessions"] and row["originalPrice"] is None for row in rows)
    matches = [row for row in rows if row["withinTolerance"] is not None]
    return {"sample": len(rows), "bothSessions": both, "archivedOutcomes": sum(row["originalPrice"] is not None for row in rows),
            "bothSessionsWithoutArchivedOutcome": chart_only, "pairedForPriceAudit": len(matches),
            "agreeWithinTolerance": sum(row["withinTolerance"] for row in matches)}


def format_json(data):
    return json.dumps(data, indent=2, sort_keys=True, allow_nan=False) + "\n"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sources = parser.add_mutually_exclusive_group(required=True)
    sources.add_argument("--bulk", type=Path)
    sources.add_argument("--archived", type=Path)
    parser.add_argument("--extract", type=Path)
    args = parser.parse_args()
    assert args.bulk or not args.extract
    raw = REGISTRATION.read_bytes()
    registration = json.loads(raw)
    studies = checked_studies(registration)
    if args.bulk:
        observed = bulk_extract(args.bulk, registration, studies)
        if args.extract:
            with args.extract.open("x") as stream:
                stream.write(format_json(observed))
    else:
        receipt = json.loads(RECEIPT.read_bytes())
        observed = args.archived.read_bytes()
        assert sha256(raw).hexdigest() == receipt["registrationSha256"]
        assert sha256(observed).hexdigest() == receipt["objects"]["wiki-extract.json"]
        observed = json.loads(observed)
    rows = compare(studies, observed, Decimal(str(registration["maximumPriceDisagreementUsd"])))
    result = {"registrationSha256": sha256(raw).hexdigest(), "summary": counts(rows),
              "byFormation": {session: counts([row for row in rows if row["formation"] == session])
                              for session in sorted({row["formation"] for row in rows})},
              "priceChecks": rows}
    rendered = format_json(result)
    if args.archived:
        assert sha256(rendered.encode()).hexdigest() == receipt["scoreSha256"]
    print(rendered, end="")


if __name__ == "__main__":
    main()
