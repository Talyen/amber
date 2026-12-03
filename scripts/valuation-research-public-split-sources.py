"""Compare no-cost split leads with share actions reviewed in development."""

import argparse
import csv
import json
from collections import defaultdict
from datetime import date
from hashlib import sha256
from math import isclose, isfinite
from pathlib import Path

import duckdb


RESEARCH = Path("research/valuation")
POLICIES = [
    *(f"cohorts/{cohort}/cash-outcome-policy.json" for cohort in (
        "ivv-2014q2", "ivv-2014q3", "ivv-2014q4", "ivv-2015q1", "spy-2020q3", "spy-2020q4", "spy-2021q1",
    )),
    "cohorts/ijr-2023q3/three-year-share-reconciliation.json",
    "cohorts/mdy-2023q3/three-year-reconciliation.json",
    "pilots/spy-2020q2/fundamental-cash-alignment-policy.json",
]
MARKET_REVISION = "slqdfati3pid08mhdgcva29g1a5mfshh"
MARKET_SHA256 = "fe9c17b28246ec2355fd84aede0960c610263e875022222b817907f0c0c8ed74"
FILING_REVISION = "0073c0656328bf17ad6dd8e52c13272953e37b63"
FILING_SHA256 = "3fe51d8fcf9890c006b74ddc50f254d7b8177c13f4e0202ff3aba0b899260b93"
MARKET_LEAD_WINDOW_DAYS = 45


def read_pinned(path, expected):
    raw = path.read_bytes()
    if sha256(raw).hexdigest() != expected:
        raise ValueError(f"Evidence digest changed: {path}")
    return raw


def reviewed_events():
    events = defaultdict(set)
    policies = {}
    for filename in POLICIES:
        raw = (RESEARCH / filename).read_bytes()
        policies[filename] = sha256(raw).hexdigest()
        for event in json.loads(raw)["verifiedSplits"]:
            issuer = event["issuerId"]
            factor = event["factor"]
            if len(issuer) != 10 or not issuer.isdecimal() or not isfinite(factor) or factor <= 0 or factor == 1:
                raise ValueError(f"Invalid reviewed split in {filename}")
            events[issuer, date.fromisoformat(event["date"]), factor].add(event["ticker"])
    return events, policies


def audit_retrospective(archive, events):
    study_2020 = json.loads((RESEARCH / "operating-size-horizons-2020q3-score.json").read_bytes())["cohortScores"]
    study_2023 = json.loads((RESEARCH / "largecap-operating-2023q3-score.json").read_bytes())
    root_2020 = archive / "operating-size-horizons-2020q3"
    root_2023 = archive / "fundamentals-spy-2023q3"
    studies = [
        *((f"2020-{fund}", root_2020 / f"{fund}-freeze", root_2020 / f"{fund}-outcomes", summary["scoreSha256"])
          for fund, summary in study_2020.items()),
        ("2023-SPY", root_2023 / "retro-freeze", root_2023 / "outcomes", study_2023["offlineReplayScoreSha256"]),
    ]
    records = []
    for label, formation, outcomes, score_sha in studies:
        score = json.loads(read_pinned(outcomes / "score.json", score_sha))
        receipt = json.loads(read_pinned(formation / "receipt.json", score["forecastReceiptSha256"]))
        forecasts = json.loads(read_pinned(formation / "fundamental-forecasts.json", receipt["forecastSha256"]))
        start = date.fromisoformat(forecasts["decisionDate"])
        modeled = {row["issuerId"]: row["ticker"] for row in forecasts["rows"] if row.get("anchor")}
        for horizon, digest in score["collectionPins"].items():
            observation = json.loads(read_pinned(outcomes / f"year-{horizon}" / "receipts.json", digest))
            cutoff = date.fromisoformat(min(observation["observedAt"][:10], score["splitScreen"]["through"]))
            eligible = set(observation["splitArchiveCsv"]["eligibleTickers"])
            relevant = [(issuer, day) for issuer, day, _ in events if issuer in modeled and start < day <= cutoff]
            unflagged = [{"issuerId": issuer, "effectiveDate": day.isoformat()} for issuer, day in relevant if modeled[issuer] in eligible]
            records.append({"study": label, "horizon": int(horizon), "collectionSha256": digest,
                            "knownActionCheckpoints": len(relevant), "unflagged": unflagged})
    return {"knownActionCheckpoints": sum(row["knownActionCheckpoints"] for row in records),
            "unflagged": sum(len(row["unflagged"]) for row in records), "checks": records}


def audit(market_path, filing_path, retrospective_archive=None):
    market_rows = defaultdict(list)
    for row in csv.DictReader(read_pinned(market_path, MARKET_SHA256).decode().splitlines()):
        to_factor, for_factor = float(row["to_factor"]), float(row["for_factor"])
        if to_factor > 0 and for_factor > 0 and to_factor != for_factor:
            market_rows[row["act_symbol"]].append((date.fromisoformat(row["ex_date"]), to_factor / for_factor))

    read_pinned(filing_path, FILING_SHA256)
    with duckdb.connect() as query:
        query.execute("SET timezone = 'UTC'")
        rows = query.execute("SELECT cik, ratio, detected_after::date, detected_before::date FROM read_parquet(?)",
                             [str(filing_path)]).fetchall()
    filing_rows = defaultdict(list)
    for issuer, ratio, start, end in rows:
        filing_rows[issuer].append((ratio, start, end))

    events, policies = reviewed_events()
    exact = nearby = filing_ratio = filing_window = exact_or_window = lead_in_either = 0
    gaps = []
    for (issuer, day, factor), symbols in sorted(events.items()):
        matching_dates = sorted({session for symbol in symbols for session, ratio in market_rows[symbol]
                                 if isclose(ratio, factor, rel_tol=0, abs_tol=0.0001)
                                 and abs((session - day).days) <= MARKET_LEAD_WINDOW_DAYS})
        matching_filings = [(start, end) for ratio, start, end in filing_rows[issuer]
                            if isclose(ratio, factor, rel_tol=0, abs_tol=0.0001)]
        durations = [(end - start).days for start, end in matching_filings if start and end and start <= day <= end]
        exact += day in matching_dates
        nearby += bool(matching_dates)
        filing_ratio += bool(matching_filings)
        filing_window += bool(durations)
        exact_or_window += day in matching_dates or bool(durations)
        lead_in_either += bool(matching_dates or durations)
        if day not in matching_dates:
            gaps.append({"issuerId": issuer, "reviewedEffectiveDate": day.isoformat(), "newPerOld": factor,
                         "recordedSymbols": sorted(symbols), "nearbyMarketDates": [item.isoformat() for item in matching_dates],
                         "shortestEnclosingFilingIntervalDays": min(durations, default=None)})
    receipt = {
        "schemaVersion": 1,
        "scope": "Positive-event discovery check against previously reviewed split evidence. Exact live coverage still needs an independently verified security class, effective date and split ratio.",
        "reviewedEvents": len(events),
        "distinctReviewedIssuers": len({issuer for issuer, _, _ in events}),
        "reviewedEffectiveDates": [min(day for _, day, _ in events).isoformat(), max(day for _, day, _ in events).isoformat()],
        "policyPins": policies,
        "marketSource": {"url": f"https://www.dolthub.com/csv/post-no-preference/stocks/{MARKET_REVISION}/split",
                         "sha256": MARKET_SHA256, "revision": MARKET_REVISION, "sameDateAndRatio": exact,
                         "sameRatioWithinCalendarDays": MARKET_LEAD_WINDOW_DAYS, "matchingNearbyEvents": nearby},
        "filingSource": {"url": f"https://huggingface.co/datasets/ZipLime/corporate-actions/tree/{FILING_REVISION}",
                         "sha256": FILING_SHA256, "revision": FILING_REVISION, "matchingRatios": filing_ratio,
                         "matchingRatiosWithEnclosingIntervals": filing_window},
        "exactMarketMatchOrEnclosingFilingInterval": exact_or_window,
        "nearbyMarketMatchOrEnclosingFilingInterval": lead_in_either,
        "exceptionsToExactMarketMatches": gaps,
    }
    if retrospective_archive is not None:
        receipt["retrospectiveSplitScreenCheck"] = audit_retrospective(retrospective_archive, events)
    return receipt


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("market_csv", type=Path)
    parser.add_argument("filing_parquet", type=Path)
    parser.add_argument("--retrospective-archive", type=Path)
    arguments = parser.parse_args()
    print(json.dumps(audit(arguments.market_csv, arguments.filing_parquet, arguments.retrospective_archive), indent=2))
