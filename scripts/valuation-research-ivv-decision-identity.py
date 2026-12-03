"""Corroborate pre-existing IVV identities and frozen formation closes without opening outcomes."""

import argparse
from collections import Counter, defaultdict
import csv
from datetime import datetime, timedelta
from decimal import Decimal
import gzip
import io
import json
from pathlib import Path
import runpy


SCRIPTS = Path(__file__).resolve().parent
CROSSWALK = runpy.run_path(str(SCRIPTS / "valuation-research-ivv-market-crosswalk.py"))
LEGACY_COLUMNS = runpy.run_path(str(SCRIPTS / "valuation-research-cta-download.py"))["LEGACY_COLUMNS"]
RESEARCH, MANAGERS, checked, coverage, digest, match_rows, source_report = (
    CROSSWALK[name] for name in ("RESEARCH", "MANAGERS", "checked", "coverage", "digest", "match_rows", "source_report")
)


def session_closes(folder, day):
    compact = day.replace("-", "")
    delivery = (folder / f"{compact}.cta-source.json").read_bytes()
    source = json.loads(delivery)
    expected_url = f"https://ftp.nyse.com/cts_summary_files/CTA.Summary.EODSUM.{compact}.csv"
    raw = gzip.decompress((folder / f"{compact}.csv.gz").read_bytes())
    if source["url"] != expected_url or source["sha256"] != digest(raw) or source["uncompressedBytes"] != len(raw):
        raise ValueError(f"The CTA archive and record of delivery disagree for {day}.")
    closes = defaultdict(set)
    with io.TextIOWrapper(io.BytesIO(raw), encoding="utf-8", newline="") as stream:
        stamp = next(stream).split()
        report_date = datetime.strptime(" ".join([*stamp[1:3], stamp[5]]), "%b %d %Y").date().isoformat()
        if report_date != day or not stream.readline().encode().startswith(LEGACY_COLUMNS):
            raise ValueError(f"Unexpected CTA historical report or layout for {day}.")
        columns = LEGACY_COLUMNS.decode().rstrip(",").split(",")
        for row in csv.DictReader(stream, fieldnames=columns):
            if row["MsgCat"] != "Equity" or row["MsgType"] != "Con_EOD" or row["PrClsDate"].strip() not in {"", "_"}:
                continue
            last = Decimal(row["LastPrice"].strip().removeprefix("_") or "0")
            volume = row["TotVolume"].strip()
            if not last.is_finite() or last <= 0 or not volume.isdigit() or int(volume) == 0:
                continue
            symbol, suffix = row["Symbol"].strip(), row["Suffix"].strip()
            closes[f"{symbol}.{suffix}" if suffix else symbol].add(last)
    if not closes:
        raise ValueError(f"No same-session consolidated closing records for {day}.")
    return closes, {
        "url": expected_url, "sha256": source["sha256"], "uncompressedBytes": len(raw), "deliverySha256": digest(delivery),
    }


def closing_status(ticker, price, closes):
    if not ticker or price is None or price <= 0:
        return "no-frozen-close"
    levels = closes.get(ticker, set())
    if not levels:
        return "no-exact-symbol"
    if len(levels) != 1:
        return "conflicting-consolidated-close"
    return "exact-consolidated-last-match" if price in levels else "consolidated-last-difference"


def timestamp(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def decision_status(holdings_cusip, price, candidate):
    if not holdings_cusip:
        return "decision-only-candidate" if candidate else "original-identity-unresolved"
    if price is None or price <= 0:
        return "frozen-close-unavailable"
    if candidate is None:
        return "decision-identity-unconfirmed"
    return "corroborated" if holdings_cusip == candidate else "conflicting-decision-candidate"


def verify(archive, published_holdings):
    scope_raw = (RESEARCH / "market-expansion-scope-receipt.json").read_bytes()
    scope = json.loads(scope_raw)
    prior_raw = (RESEARCH / "market-ivv-share-class-receipt.json").read_bytes()
    prior = json.loads(prior_raw)
    portfolios = json.loads(checked(RESEARCH / "market-expansion-portfolio-receipt.json",
                                    prior["marketPortfolioReceiptSha256"]))
    if digest(scope_raw) != prior["marketScopeSha256"]:
        raise ValueError("The holdings crosswalk belongs to a different set of frozen formations.")
    sources = archive / "market-ivv-identities"
    holdings = defaultdict(dict)
    for row in checked(published_holdings, prior["indexSha256"]).splitlines():
        record = json.loads(row)
        holdings[record["formation"]][record["holdingKey"]] = record["cusip"]
    portfolio_digests = {row["id"]: row["intendedWeightsSha256"] for row in portfolios["formations"]}
    receipt, ledger = [], []
    for formation in scope["formations"]:
        label = formation["id"]
        if label not in holdings:
            continue
        close = formation["decisionAt"]
        day = close[:10]
        decision_time = timestamp(close)
        # Later publication corroborates a value as of the frozen session. It cannot alter selection.
        review_cutoff = (decision_time + timedelta(days=60)).isoformat().replace("+00:00", "Z")
        indexes, marks = zip(*(source_report(sources, cik, day, review_cutoff) for cik in MANAGERS))
        if any(timestamp(mark["acceptedAt"]) <= decision_time for mark in marks):
            raise ValueError(f"A cited report does not follow the decision close: {label}.")
        quotes, cta_pin = session_closes(sources / "decision-cta", day)
        decisions = {}
        for raw in checked(archive / "snapshots/objects" / formation["decisionRowsSha256"], formation["decisionRowsSha256"]).splitlines():
            row = json.loads(raw, parse_float=Decimal)
            key = row["securityId"]
            if key in holdings[label]:
                decisions[key] = row
        if len(decisions) != formation["equityCandidates"] or decisions.keys() != holdings[label].keys():
            raise ValueError(f"The frozen ledger does not cover each original equity: {label}.")
        entry_time = timestamp(formation["scheduledEntryAt"])
        for row in decisions.values():
            if timestamp(row["decisionAt"]) != decision_time or timestamp(row["scheduledEntryAt"]) != entry_time:
                raise ValueError(f"The frozen decision clock changed: {label}.")
        priced = [{"holdingKey": key, "name": row["name"], "shares": 1,
                   "valueUsd": row["decisionPrice"], "roundingUsd": Decimal(0)}
                  for key, row in decisions.items() if row["decisionPrice"] is not None and row["decisionPrice"] > 0]
        inferred = {row["holdingKey"]: row["cusip"] for row in match_rows(priced, indexes)}
        rows = []
        for key, row in decisions.items():
            ticker, price = row["ticker"], row["decisionPrice"]
            original, candidate = holdings[label][key], inferred.get(key)
            status = decision_status(original, price, candidate)
            rows.append({"formation": label, "holdingKey": key, "ticker": ticker, "originalCusip": original,
                         "decisionCandidateCusip": candidate, "status": status,
                         "frozenDecisionPriceUsd": str(price) if price is not None else None,
                         "ctaConsolidatedLastUsd": [str(level) for level in sorted(quotes.get(ticker, ()))],
                         "ctaStatus": closing_status(ticker, price, quotes)})
        identity = {row["holdingKey"] for row in rows if row["status"] == "corroborated"}
        market = {row["holdingKey"] for row in rows if row["ctaStatus"] == "exact-consolidated-last-match"}
        weights = portfolio_digests[label]
        strategies = json.loads(checked(archive / "snapshots/objects" / weights, weights))
        ledger.extend(rows)
        receipt.append({"id": label, "decisionAt": close, "equityPositions": len(rows),
                        "decisionRowsSha256": formation["decisionRowsSha256"], "reviewedReportsThrough": review_cutoff,
                        "managerSources": marks, "ctaSource": cta_pin, "pricedEquityPositions": len(priced),
                        "identityStatus": dict(sorted(Counter(row["status"] for row in rows).items())),
                        "ctaStatus": dict(sorted(Counter(row["ctaStatus"] for row in rows).items())),
                        "bothSourcesCorroborated": len(identity & market), "intendedWeightsSha256": weights,
                        "portfolioCoverage": {"sameShareClassAndDecisionMark": coverage(strategies, identity),
                                              "alsoCtaConsolidatedLastMatch": coverage(strategies, identity & market)}})
    return receipt, ledger, prior_raw


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("private_archive", type=Path)
    parser.add_argument("holdings_crosswalk", type=Path)
    parser.add_argument("output_index", type=Path)
    args = parser.parse_args()
    formations, rows, prior = verify(args.private_archive, args.holdings_crosswalk)
    index = b"".join((json.dumps(row, separators=(",", ":")) + "\n").encode() for row in rows)
    with args.output_index.open("xb") as target:
        target.write(index)
    receipt = {"schemaVersion": 1, "mode": "decision-close-share-class-corroboration",
               "holdingsCrosswalkReceiptSha256": digest(prior), "indexSha256": digest(index),
               "summary": {"equityPositions": len(rows),
                           "pricedEquityPositions": sum(row["pricedEquityPositions"] for row in formations),
                           "sameShareClassAndDecisionMark": sum(row["status"] == "corroborated" for row in rows),
                           "ctaExactCloseMatches": sum(row["ctaStatus"] == "exact-consolidated-last-match" for row in rows),
                           "bothSourcesCorroborated": sum(row["bothSourcesCorroborated"] for row in formations)},
               "formations": formations}
    print(json.dumps(receipt, indent=2))
