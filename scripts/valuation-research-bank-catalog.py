"""Recheck gaps in the frozen bank SEC catalog against newly archived submissions."""

import argparse
from collections import Counter
from datetime import date, datetime, timedelta, timezone
import importlib.util
import json
from pathlib import Path
import re
from urllib.parse import urlencode


HERE = Path(__file__).resolve()
SPEC = importlib.util.spec_from_file_location("bank_scope", HERE.with_name("valuation-research-bank-scope.py"))
SCOPE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SCOPE)
SOURCE = SCOPE.SOURCE
SCOPE_RECEIPT = "bank-outcome-scope-receipt"
FUNDAMENTALS = "bank-fundamentals-freeze"
CATALOG_END = "2026-03-31"
OFFICIAL_SEARCH = "https://efts.sec.gov/LATEST/search-index"


def relevant_parts(cik, root):
    if int(root["cik"]) != int(cik):
        raise ValueError(f"SEC current submissions CIK differs: {cik}")
    names = set()
    for part in root["filings"]["files"]:
        name, start, end, count = (part[key] for key in ("name", "filingFrom", "filingTo", "filingCount"))
        if (not re.fullmatch(rf"CIK{cik}-submissions-\d{{3,}}\.json", name) or name in names or
                SCOPE.day(start) != start or SCOPE.day(end) != end or start > end or type(count) is not int or count < 1):
            raise ValueError(f"Invalid SEC archive segment metadata: {part}")
        names.add(name)
        if end >= SCOPE.FIRST and start <= CATALOG_END:
            yield part


def boundary_query(cik, part, archived_last, adjacent_first):
    first = min(part["filingTo"], archived_last, adjacent_first)
    last = max(part["filingTo"], archived_last, adjacent_first)
    # Include surrounding filings so each side of the partition can be checked.
    start = (date.fromisoformat(first) - timedelta(days=45)).isoformat()
    end = (date.fromisoformat(last) + timedelta(days=45)).isoformat()
    params = {"ciks": cik, "forms": "8-K", "startdt": start, "enddt": end, "dateRange": "custom", "from": "0"}
    return f"boundary-{part['name']}", f"{OFFICIAL_SEARCH}?{urlencode(params)}", start, end


def index_rows(cik, start, end, response):
    query = response["query"]
    expected = [{"terms": {"root_forms": ["8-K"]}}, {"terms": {"ciks": [cik]}},
                {"term": {"sequence": {"value": 1}}}, {"range": {"file_date": {"gte": start, "lte": end}}}]
    criteria = query["query"]["bool"]
    total = response["hits"]["total"]
    hits = response["hits"]["hits"]
    if (criteria["filter"] != expected or any(criteria[key] for key in ("must", "must_not", "should")) or
            query["from"] != 0 or response["timed_out"] or response["_shards"]["failed"] or
            total["relation"] != "eq" or total["value"] != len(hits)):
        raise ValueError(f"Incomplete or mis-scoped SEC index response: {cik} {start}–{end}")
    records = {}
    for hit in hits:
        row = hit["_source"]
        access, filed, form = (row[key] for key in ("adsh", "file_date", "form"))
        if (cik not in row["ciks"] or row["sequence"] != 1 or form not in SCOPE.COMPLETION_FORMS or
                not start <= filed <= end or not SCOPE.day(filed) == filed or
                not re.fullmatch(r"\d{10}-\d{2}-\d{6}", access) or not hit["_id"].startswith(access + ":") or access in records):
            raise ValueError(f"Unexpected SEC search hit: {cik} {hit['_id']}")
        records[access] = {"filed": filed, "form": form}
    return records


def submission_rows(groups, start, end):
    records = {}
    for group in groups:
        for access, filed, form in zip(group["accessionNumber"], group["filingDate"], group["form"]):
            if form in SCOPE.COMPLETION_FORMS and start <= filed <= end:
                row = {"filed": filed, "form": form}
                if records.setdefault(access, row) != row:
                    raise ValueError(f"Conflicting SEC form or filing date in submissions: {access}")
    return records


def current_issuer(cik, load, verify_boundaries=True):
    def submissions(name):
        return load(name, f"https://data.sec.gov/submissions/{name}")

    root_hash, root = submissions(f"CIK{cik}.json")
    sources = {"submissions.json.gz": root_hash}
    recent = root["filings"]["recent"]
    segments = sorted(relevant_parts(cik, root), key=lambda part: part["filingTo"], reverse=True)
    original_groups = [recent]
    for part in segments:
        name = part["name"]
        ref, rows = submissions(name)
        accessions, dates = rows["accessionNumber"], rows["filingDate"]
        if len({len(accessions), len(dates), len(rows["form"])}) != 1 or len(set(accessions)) != len(accessions):
            raise ValueError(f"Repeated accessions or inconsistent dates in current partition: {name}")
        sources[name + ".gz"] = ref
        original_groups.append(rows)
    notices, gaps = SCOPE.filed_timeline(cik, sources)
    boundaries = []
    for part, newer, archived in zip(segments, original_groups, original_groups[1:]):
        if part["name"] + ":coverage-differs" not in gaps:
            continue
        dates = archived["filingDate"]
        if part["filingCount"] != len(dates) or part["filingFrom"] != min(dates):
            continue
        query = boundary_query(cik, part, max(dates), min(newer["filingDate"]))
        key, url, start, end = query
        result = {"query": list(query), "archiveLastFiling": max(dates), "metadataLastFiling": part["filingTo"],
                  "followingFirstFiling": min(newer["filingDate"])}
        if verify_boundaries:
            _, data = load(key, url)
            filed = submission_rows(original_groups, start, end)
            index = index_rows(cik, start, end, data)
            result.update({"filingsInSubmissions": len(filed), "filingsInIndex": len(index),
                           "indexOnly": {x: index[x] for x in sorted(index.keys() - filed.keys())},
                           "submissionsOnly": {x: filed[x] for x in sorted(filed.keys() - index.keys())},
                           "conflicting": sorted(x for x in filed.keys() & index.keys() if filed[x] != index[x]),
                           "indexCorroborates": index == filed})
        boundaries.append(result)
    return notices, gaps, segments, boundaries


def compare_window(row, recovered, gaps, start, end):
    prior = {notice["accession"]: notice for notice in row["secItem201Filings"]}
    current = {notice["accession"]: notice for notice in recovered if start < notice["reportedEventDate"] <= end}
    return {
        "currentCatalogGaps": gaps,
        "addedCatalogNotices": [current[access] for access in sorted(current.keys() - prior.keys())],
        "originalCatalogNoticesMissingFromRefetch": sorted(prior.keys() - current.keys()),
        "changedCatalogNotices": [{"original": prior[access], "current": current[access]}
                                  for access in sorted(prior.keys() & current.keys()) if prior[access] != current[access]],
    }


def run(args):
    scope, scope_digest = SOURCE.receipt(SCOPE_RECEIPT)
    foundation, foundation_digest = SOURCE.receipt(FUNDAMENTALS)
    if scope["dependencySha256"][FUNDAMENTALS] != foundation_digest:
        raise ValueError("The scope screen uses a different original submissions archive")
    deps = {SCOPE_RECEIPT: scope_digest, FUNDAMENTALS: foundation_digest}
    replay = json.loads(args.source_receipt.read_text()) if args.source_receipt else None
    if replay and replay["dependencySha256"] != deps:
        raise ValueError("The current catalog replay uses different historical inputs")
    rows = json.loads(SOURCE.archived(scope["detail"]))
    ciks = sorted({case["cik"] for cohort in rows for case in cohort["cases"] if case["missingSecCatalogSegments"]})
    if any(not re.fullmatch(r"\d{10}", cik) for cik in ciks):
        raise ValueError("Invalid issuer in frozen scope screen")

    pins, current = {}, {}
    for cik in ciks:
        frozen_sources = foundation["sources"][cik]
        _, original_gaps = SCOPE.filed_timeline(cik, frozen_sources)

        def load(filename, url):
            if replay:
                pin = replay["sources"][filename]
                raw = SOURCE.archived(pin["compressedSha256"])
                if pin["source"] != url or pin["originalSha256"] != SOURCE.digest(raw):
                    raise ValueError(f"Current catalog archive mismatch: {filename}")
            else:
                path = args.directory / (filename + ".gz")
                raw, checksum = SOURCE.stage_html(path)
                staged_at = datetime.fromtimestamp(path.stat().st_mtime, timezone.utc).isoformat(timespec="seconds")
                pin = {"source": url, "originalSha256": SOURCE.digest(raw), "compressedSha256": checksum,
                       "locallyArchivedAt": staged_at}
            pins[filename] = pin
            return pin["compressedSha256"], json.loads(raw)

        notices, fresh_gaps, segments, boundaries = current_issuer(cik, load)
        uncorroborated = set(fresh_gaps)
        for boundary in boundaries:
            if boundary["indexCorroborates"]:
                name = boundary["query"][0].removeprefix("boundary-")
                uncorroborated.remove(name + ":coverage-differs")
        current[cik] = {"originalGaps": original_gaps, "currentGaps": fresh_gaps,
                        "uncorroboratedBoundaries": sorted(uncorroborated), "boundaryReviews": boundaries,
                        "currentSegments": segments, "currentNotices": notices}

    counts, detail, additional, focused = Counter(), [], {}, set()
    for cohort in rows:
        start, end = cohort["formationFiscalPeriod"], cohort["targetFiscalPeriod"]
        cases = []
        for row in cohort["cases"]:
            if row["cik"] not in current:
                continue
            newer = current[row["cik"]]
            before, after = newer["originalGaps"], newer["currentGaps"]
            if row["missingSecCatalogSegments"] != before:
                raise ValueError(f"Could not reproduce the original gaps for {row['cik']}")
            comparison = compare_window(row, newer["currentNotices"], after, start, end)
            added = comparison["addedCatalogNotices"]
            priority = row["tangibleEarningsAndBankLinks"] or row["reviewedShareBasis"] is not None
            for notice in added:
                access = notice["accession"]
                if additional.setdefault(access, notice) != notice:
                    raise ValueError(f"Conflicting recovered accession {access}")
                if priority:
                    focused.add(access)
            counts["coveredWindows"] += 1
            counts["windowsWithOriginalGaps"] += bool(before)
            counts["windowsWithOriginalGapsAndCompleteCurrentPartitions"] += bool(before and not after)
            counts["windowsWithOriginalGapsAndCorroboratedCurrentPartitions"] += bool(
                before and not newer["uncorroboratedBoundaries"])
            counts["windowsWithNewItem201Notices"] += bool(added)
            counts["windowsWithDifferentMetadata"] += bool(comparison["changedCatalogNotices"])
            counts["windowsWithOriginalNoticesAbsentInRefetch"] += bool(comparison["originalCatalogNoticesMissingFromRefetch"])
            counts["newNoticeOccurrences"] += len(added)
            counts["priorityWindowsWithNewNotices"] += bool(added and priority)
            cases.append({"cik": row["cik"], "ticker": row["ticker"], "hasPairedTangibleOrReviewedShareEvidence": priority,
                          "originalCatalogGaps": before, "uncorroboratedCurrentBoundaries": newer["uncorroboratedBoundaries"],
                          **comparison})
        detail.append({"decisionAt": cohort["decisionAt"], "cases": cases})
    return {
        "schemaVersion": 1, "mode": "bank-sec-catalog-gap-recovery", "dependencySha256": deps,
        "policy": "Fresh SEC submission records supplement the frozen outcome archive. Confirm count and date coverage "
                  "against the corresponding partition metadata. Where only the maximum filing date disagrees, "
                  "compare the entire adjacent 8-K accession set against the SEC full-text filing index. "
                  "Preserve original notices and any conflicts. Catalog corroboration is distinct from financial scope.",
        "counts": {**counts, "issuersRefetched": len(ciks), "issuersWithCompleteCurrentPartitions": sum(
            not row["currentGaps"] for row in current.values()), "newDistinctNotices": len(additional),
            "issuersWithCorroboratedCurrentPartitions": sum(not row["uncorroboratedBoundaries"] for row in current.values()),
            "indexBoundaryReviews": sum(len(row["boundaryReviews"]) for row in current.values()),
            "corroboratedIndexBoundaries": sum(b["indexCorroborates"] for row in current.values() for b in row["boundaryReviews"]),
            "indexedCurrentReportsAcrossReviewedBoundaries": sum(
                b["filingsInIndex"] for row in current.values() for b in row["boundaryReviews"]),
            "newDistinctNoticesInPriorityWindows": len(focused)},
        "sources": dict(sorted(pins.items())), "issuers": SOURCE.store(current), "detail": SOURCE.store(detail),
        "addedAccessions": SOURCE.store({"notices": dict(sorted(additional.items())), "priority": sorted(focused)}),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, default=Path(".valuation-backtest/bank-roster/catalog-recovery"))
    parser.add_argument("--source-receipt", type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    report = run(args)
    args.output.write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report["counts"], sort_keys=True))
