import argparse
import csv
import gzip
import hashlib
import io
import json
from collections import Counter, defaultdict
from datetime import datetime
from decimal import Decimal
from pathlib import Path
from xml.etree import ElementTree

benchmark_sample_sizes = {"2020-07-01": 25702251, "2026-11-27": 46567464}
pilot_sample_sizes = {
    "2020-06-30": 25967968,
    "2020-07-01": 25702251,
    "2025-06-30": 36956517,
    "2025-07-01": 36610464,
}
consolidated_types = {"ConsEOD", "ConsolidatedEODSummary", "FractionalConsolidatedEODSummary"}
participant_types = {"PartEOD", "ParticipantEODSummary", "FractionalParticipantEODSummary"}


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def read_summaries(raw, day, tickers=None):
    consolidated = defaultdict(list)
    participants = defaultdict(list)
    with io.TextIOWrapper(io.BytesIO(raw), encoding="utf-8", newline="") as stream:
        report_stamp = next(stream).split()
        report_date = datetime.strptime(" ".join([*report_stamp[1:3], report_stamp[5]]), "%b %d %Y")
        if report_date.date().isoformat() != day:
            raise ValueError(f"CTA report date {report_date.date()} disagrees with {day}")
        for row in csv.DictReader(stream):
            if row["instrumentType"] != "Equity" or row["prevClosePriceDate"] != "_":
                continue
            ticker = row["Symbol"].strip()
            if tickers is not None and ticker not in tickers:
                continue
            close = Decimal(row["lastClosePrice"] or "0")
            volume = Decimal(row["totalVolume"] or "0")
            if close <= 0 or volume <= 0:
                continue
            if row["Msg Cat/Type"] in consolidated_types:
                consolidated[ticker].append(row)
            elif row["Msg Cat/Type"] in participant_types:
                participants[ticker].append(row)
    if tickers is None and (not consolidated or not participants):
        raise ValueError("Missing CTA consolidated or participant summaries")
    return consolidated, participants


def prices(rows):
    return [Decimal(row["lastClosePrice"]) for row in rows]


def compare(ticker, expected, consolidated, participants):
    market_rows = consolidated[ticker]
    if not market_rows:
        return "no-exact-symbol", None
    venues = {row["primaryListingMarketPartiId"] for row in market_rows}
    if len(venues) != 1:
        return "unstable-listing-venue", None
    venue = next(iter(venues))
    listing_rows = [row for row in participants[ticker] if row["partiId"] == venue]
    if not listing_rows:
        return "no-primary-participant-summary", None
    market_prices, listing_prices = prices(market_rows), prices(listing_rows)
    details = {
        "listingVenue": venue,
        "consolidatedReports": len(market_rows),
        "primaryParticipantReports": len(listing_rows),
        "consolidatedLast": [str(price) for price in sorted(set(market_prices))],
        "primaryParticipantLast": [str(price) for price in sorted(set(listing_prices))],
        "archivedClose": str(expected),
    }
    if len(set(listing_prices)) != 1:
        return "unstable-primary-participant-last", details
    if expected is None:
        return "primary-participant-close", details
    if listing_prices[0] == expected:
        return "exact-primary-participant-match", details
    return "primary-participant-difference", details



def benchmark_screen(archive, local):
    pilot = local / "pilot-spy-2020q2/outcome-evidence-v2.json"
    benchmark_inputs = [
        local / "prospective-benchmark-long-rehearsal" / f"{ticker}-benchmark-inputs.json"
        for ticker in ("SPY", "MDY", "IJR")
    ]
    samples = []
    for day, size in benchmark_sample_sizes.items():
        sample, consolidated, participants = read_sample(archive, day, size)
        sample["benchmarks"] = {}
        for input_file in benchmark_inputs:
            input_value = json.loads(input_file.read_text(), parse_float=Decimal)
            expected = next(quote["close"] for quote in input_value["closes"] if quote["session"] == day)
            status, evidence = compare(input_value["id"], expected, consolidated, participants)
            sample["benchmarks"][input_value["id"]] = {
                "status": status,
                "referenceSha256": sha(input_file),
                **(evidence or {}),
            }
        if day == "2020-07-01":
            positions = json.loads(pilot.read_text(), parse_float=Decimal)["rows"]
            entries = []
            for row in positions:
                entry = (row.get("fromExecution") or {}).get("entry", {})
                if row.get("ticker") and entry.get("session") == day:
                    entries.append((row["ticker"], entry["close"]))
            coverage = Counter()
            for ticker, expected in entries:
                status, _ = compare(ticker, expected, consolidated, participants)
                coverage[status] += 1
            sample["pilotEntryComparison"] = {
                "referenceSha256": sha(pilot),
                "positions": len(positions),
                "previouslyObservedEntryClosesWithTicker": len(entries),
                "counts": dict(sorted(coverage.items())),
            }
        samples.append(sample)
    receipt = {
        "schemaVersion": 1,
        "mode": "CTA Tape A and B anonymous archive screening",
        "files": "https://www.ctaplan.com/files",
        "directory": "https://ftp.nyse.com/cts_summary_files/",
        "specification": "https://www.ctaplan.com/publicdocs/ctaplan/CTS_Pillar_Output_Specification.pdf",
        "indexedFileCount": 3250,
        "firstIndexedSession": "2014-01-02",
        "lastIndexedSession": "2026-11-30",
        "comparisonRule": "Match exact ticker, primary listing venue, positive volume, and no prior-close carry on each session. Require agreeing primary-participant prices across all observed iterations. Compare nominal prices exactly. The reports lack permanent security identifiers and settlement cash flows.",
        "samples": samples,
    }
    return receipt


def primary_participant_closes(archive, day):
    with gzip.open(archive, "rb") as stream:
        raw = stream.read()
    consolidated, participants = read_summaries(raw, day)
    quotes = {}
    for ticker in consolidated:
        # Reuse the instrument, liquidity and primary-listing checks used by
        # the historical source screen. There is no reference close here.
        status, evidence = compare(ticker, None, consolidated, participants)
        if status == "primary-participant-close":
            quotes[ticker] = {
                "venue": evidence["listingVenue"],
                "close": evidence["primaryParticipantLast"][0],
            }
    return {"session": day, "sourceSha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw), "quotes": quotes}


def read_sample(archive, day, size):
    timestamp = day.replace("-", "")
    path = archive / f"{timestamp}.csv.gz"
    with gzip.open(path, "rb") as stream:
        raw = stream.read()
    if len(raw) != size:
        raise ValueError(f"{path} has {len(raw)} uncompressed bytes, expected {size}")
    consolidated, participants = read_summaries(raw, day)
    metadata = {
        "session": day,
        "url": f"https://ftp.nyse.com/cts_summary_files/CTA.Summary.EODSUM.{timestamp}.csv",
        "bytes": size,
        "sha256": hashlib.sha256(raw).hexdigest(),
        "distinctEquitySymbolsWithPositiveConsolidatedVolume": len(consolidated),
    }
    return metadata, consolidated, participants


def fund_marks(path, day, filer="0000884394"):
    fund = ElementTree.parse(path)
    if (fund.findtext(".//{*}regCik"), fund.findtext(".//{*}repPdDate")) != (filer, day):
        raise ValueError(f"Wrong N-PORT filer or period in {path}")
    marks = {}
    for row in fund.findall(".//{*}invstOrSec"):
        fields = ("curCd", "units", "fairValLevel", "assetCat", "payoffProfile")
        if tuple(row.findtext(f"{{*}}{field}") for field in fields) != ("USD", "NS", "1", "EC", "Long"):
            continue
        shares = Decimal(row.findtext("{*}balance"))
        value = Decimal(row.findtext("{*}valUSD"))
        isin = row.find("{*}identifiers/{*}isin")
        if shares <= 0 or value <= 0 or isin is None:
            continue
        sid = "ISIN:" + isin.get("value")
        if sid in marks:
            raise ValueError(f"Ambiguous class {sid} in {path}")
        marks[sid] = (value / shares).quantize(Decimal("0.01"))
    return marks


def archived_exits(quote_files, days):
    revision = "slqdfati3pid08mhdgcva29g1a5mfshh"
    prices_by_key = {}
    for quote_file in quote_files:
        document = json.loads(quote_file.read_text())
        if document["query_execution_status"] != "Success" or f"AS OF '{revision}'" not in document["sql_query"]:
            raise ValueError(f"Wrong market revision in {quote_file}")
        for row in document["rows"]:
            if row["date"] not in days or int(row["volume"] or 0) <= 0 or Decimal(row["close"] or 0) <= 0:
                continue
            key = (row["act_symbol"], row["date"])
            if key in prices_by_key:
                raise ValueError(f"Duplicate market quote {key}")
            prices_by_key[key] = Decimal(row["close"])
    return prices_by_key


def summarize_closes(quotes, consolidated, participants):
    statuses = {}
    details_by_sid = {}
    for sid, (ticker, expected) in quotes.items():
        status, details = compare(ticker, expected, consolidated, participants)
        statuses[sid] = status
        if details is not None:
            details_by_sid[sid] = (ticker, details)
    matched = {sid for sid, status in statuses.items() if status == "exact-primary-participant-match"}
    return {
        "counts": dict(sorted(Counter(statuses.values()).items())),
        "priceDisagreements": {
            sid: {"ticker": details_by_sid[sid][0], **details_by_sid[sid][1]}
            for sid, status in sorted(statuses.items())
            if status in {"primary-participant-difference", "unstable-primary-participant-last"}
        },
    }, matched


def pilot_screen(archive, local):
    decision, entry, forecast_exit, portfolio_exit = pilot_sample_sizes
    pilot = local / "pilot-spy-2020q2"
    decisions_file = pilot / "decision-v2/decisions.jsonl"
    portfolios_file = pilot / "decision-v2/portfolios.json"
    evidence_file = pilot / "outcome-evidence-v2.json"
    original_fund = pilot / "inputs/2020-06-30-spy-0001752724-20-177260.xml"
    terminal_fund = pilot / "outcome-inputs/2025-06-30-spy-0001752724-25-211156.xml"
    quote_files = sorted((pilot / "outcome-inputs").glob("closes-*.json"))
    if not quote_files:
        raise ValueError("Missing original market archive responses")

    source_paths = [decisions_file, portfolios_file, evidence_file, original_fund, terminal_fund, *quote_files]
    decisions = [json.loads(line, parse_float=Decimal) for line in decisions_file.read_text().splitlines()]
    portfolios = json.loads(portfolios_file.read_text())
    outcome = json.loads(evidence_file.read_text(), parse_float=Decimal)
    if sha(terminal_fund) != outcome["terminalHoldingsSha256"]:
        raise ValueError("The terminal filing does not match the frozen outcome evidence")
    evidence = outcome["rows"]
    original_marks = fund_marks(original_fund, decision)
    terminal_marks = fund_marks(terminal_fund, forecast_exit)
    archive_closes = archived_exits(quote_files, {forecast_exit, portfolio_exit})
    tickers = {row["securityId"]: row["ticker"] for row in decisions if row["ticker"]}
    quotes = {
        decision: {
            sid: (ticker, original_marks[sid])
            for sid, ticker in tickers.items() if sid in original_marks
        },
        entry: {},
        forecast_exit: {
            sid: (ticker, terminal_marks[sid])
            for sid, ticker in tickers.items() if sid in original_marks and sid in terminal_marks
        },
    }
    for row in evidence:
        sid = row["securityId"]
        start = (row.get("fromExecution") or {}).get("entry", {})
        if sid in original_marks and sid in tickers and row.get("ticker") == tickers[sid] and start.get("session") == entry:
            quotes[entry][sid] = (tickers[sid], start["close"])

    samples = {}
    matched = {}
    for day, size in pilot_sample_sizes.items():
        sample, consolidated, participants = read_sample(archive, day, size)
        if day == portfolio_exit:
            quotes[day] = {
                sid: (ticker, archive_closes[ticker, day])
                for sid, ticker in tickers.items()
                if sid in matched[forecast_exit] and (ticker, day) in archive_closes
            }
        comparisons, matched[day] = summarize_closes(quotes[day], consolidated, participants)
        samples[day] = {**sample, "comparedCloses": len(quotes[day]), **comparisons}

    all_closes = set.intersection(*matched.values())
    both_formation = matched[decision] & matched[entry]
    both_exits = matched[forecast_exit] & matched[portfolio_exit]
    portfolios_review = {}
    for name, strategy in portfolios.items():
        positions = strategy["intended"]
        portfolios_review[name] = {
            "intendedPositions": len(positions),
            "coverageBySession": {
                day: sum(position["securityId"] in ids for position in positions)
                for day, ids in matched.items()
            },
            "allFourCloses": sum(position["securityId"] in all_closes for position in positions),
            "allFourClosesWeight": round(sum(position["weight"] for position in positions
                                             if position["securityId"] in all_closes), 12),
        }

    terminal_matched = matched[forecast_exit]
    no_vendor_mark = {sid for sid in terminal_matched if (tickers[sid], forecast_exit) not in archive_closes}
    return {
        "schemaVersion": 1,
        "mode": "CTA archive and SPY filing cross-check of frozen pilot closes",
        "sourceSha256": {str(path.relative_to(pilot)): sha(path) for path in source_paths},
        "comparisonRule": (
            "Join exact archived symbols. On quarter ends compare with the USD Level 1 SPY mark "
            "of the original ISIN. For the exit anniversary require the class match from the preceding "
            "session and compare with the pinned original market archive. A price match does not qualify wealth."
        ),
        "frozenPositions": len(decisions),
        "classInBothSpyFilings": len(original_marks.keys() & terminal_marks.keys()),
        "sessions": samples,
        "bothFormationCloses": len(both_formation),
        "bothExitCloses": len(both_exits),
        "allFourCloses": len(all_closes),
        "dualSourceQuarterEndMarksMissingFromOriginalMarketArchive": len(no_vendor_mark),
        "portfolios": portfolios_review,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Screen the archived CTA closing summaries.")
    parser.add_argument("archive", type=Path)
    parser.add_argument("local", type=Path)
    parser.add_argument("--pilot-closes", action="store_true")
    args = parser.parse_args()
    screen = pilot_screen if args.pilot_closes else benchmark_screen
    print(json.dumps(screen(args.archive, args.local), indent=2))
