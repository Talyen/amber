"""Find explicit post-window issuer statements that no cash dividends had been paid."""

import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import re
import runpy


HERE = Path(__file__).parent
HISTORICAL = runpy.run_path(str(HERE / "valuation-research-historical-nasdaq.py"))
FILINGS = runpy.run_path(str(HERE / "valuation-research-public-dividend-filings.py"))
SUBMISSIONS = "https://data.sec.gov/submissions/"
ARCHIVES = "https://www.sec.gov/Archives/edgar/data/"
NO_CASH = (
    re.compile(r"\b(?:we have|the company has) never (?:declared (?:or|and) )?paid (?:any )?cash dividends\b", re.I),
    re.compile(r"\b(?:we have|the company has) not (?:declared (?:or|and) )?paid (?:any )?cash dividends\b"
               r"[^.;]{0,115}\bsince (?:our |its )?inception\b", re.I),
)
STOCK_ACTION_ITEMS = {"2.01", "3.01", "3.03"}


def negative_statement(raw, patterns=NO_CASH):
    parser = FILINGS["Paragraphs"]()
    parser.feed(raw.decode("utf-8", errors="replace"))
    parser.close()
    parser.flush()
    for block in parser.paragraphs:
        if len(block) <= 1200 and not re.search(r"\b(?:preferred|preference)\s+(?:stock|shares)\b", block, re.I):
            for pattern in patterns:
                if pattern.search(block):
                    return block
    return None


def report_rows(data):
    fields = ("accessionNumber", "filingDate", "reportDate", "form", "primaryDocument", "items")
    return [dict(zip(fields, row)) for row in zip(*(data[field] for field in fields))]


def inspect_no_cash(row, read, first, last, statement_parser=negative_statement):
    issuer = row["issuerId"]
    base = {key: row[key] for key in ("securityId", "issuerId", "ticker", "size")}
    name = f"CIK{issuer}.json"
    raw = read.read("submissions-" + issuer, SUBMISSIONS + name)
    if raw is None:
        return {**base, "status": "issuer-submissions-unavailable"}
    submissions = json.loads(raw)
    if str(submissions["cik"]).zfill(10) != issuer:
        raise ValueError("The SEC submissions response identifies another issuer")
    recent = report_rows(submissions["filings"]["recent"])
    post_exit = [row for row in recent if row["form"] == "10-K" and row["reportDate"] >= last]
    report = min(post_exit, key=lambda row: (row["reportDate"], row["filingDate"])) if post_exit else None
    if not report:
        return {**base, "status": "post-window-10k-unavailable"}
    accession, filename = report["accessionNumber"], report["primaryDocument"]
    if not re.fullmatch(r"\d{10}-\d{2}-\d{6}", accession) or not re.fullmatch(r"[\w.-]+\.html?", filename, re.I):
        return {**base, "status": "unsupported-primary-document"}
    url = f"{ARCHIVES}{int(issuer)}/{accession.replace('-', '')}/{filename}"
    annual = read.read("annual-" + issuer, url)
    statement = statement_parser(annual) if annual else None
    older = submissions["filings"]["files"]
    event_rows = list(recent)
    misses = 0
    for history in older:
        filename = history["name"]
        if history["filingFrom"] > last or history["filingTo"] < first:
            continue
        if not re.fullmatch(r"CIK\d{10}-submissions-\d{3}\.json", filename) or not filename.startswith("CIK" + issuer + "-"):
            raise ValueError("Unexpected issuer history archive path")
        shard = read.read("history-" + filename.removesuffix(".json"), SUBMISSIONS + filename)
        if shard is None:
            misses += 1
        else:
            event_rows.extend(report_rows(json.loads(shard)))
    action_filings = [filing["accessionNumber"] for filing in event_rows
                      if first <= filing["filingDate"] <= last and filing["form"] in ("8-K", "8-K/A")
                      and STOCK_ACTION_ITEMS.intersection(re.split(r"\s*,\s*", filing["items"] or ""))]
    return {**base, "status": "issuer-confirms-no-cash" if statement else "no-explicit-issuer-confirmation",
            "source": url, "reportDate": report["reportDate"], "matchedParagraph": statement,
            "potentialStockActionFilingCount": len(set(action_filings)), "missingSubmissionsShards": misses}


def summarize(archive, mode):
    study, registration_sha, registry, _, targets = HISTORICAL["read_study"](archive)
    directory = study / "sec-no-cash"
    directory.mkdir(exist_ok=True)
    read = FILINGS["Sources"](directory, mode)
    first = registry["window"]["first"]
    last = registry["window"]["last"]
    targets = [row for row in targets if not row["archivedDividendLead"]]

    with ThreadPoolExecutor(max_workers=3) as pool:
        rows = list(pool.map(lambda row: inspect_no_cash(row, read, first, last), targets))
    return {"schemaVersion": 1, "registrationSha256": registration_sha, "formationSha256": registry["formationSha256"],
            "sources": read.receipts, "statuses": dict(sorted(Counter(row["status"] for row in rows).items())), "rows": rows}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--mode", choices=("collect", "replay"), required=True)
    args = parser.parse_args()
    print(json.dumps(summarize(args.archive, args.mode), indent=2, sort_keys=True))
