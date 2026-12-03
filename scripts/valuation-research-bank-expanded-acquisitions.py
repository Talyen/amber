"""Replay purchase allocations for bank histories recovered from original balance sheets."""

import argparse
from collections import Counter, defaultdict
from datetime import date
from decimal import Decimal
from functools import lru_cache
import importlib.util
import json
from pathlib import Path
import re
from urllib.parse import urlencode


SPEC = importlib.util.spec_from_file_location("bank_acquisitions", Path(__file__).with_name(
    "valuation-research-bank-acquisitions.py"))
BASE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(BASE)
SOURCE, SCOPE = BASE.SOURCE, BASE.SCOPE
RECOVERED = "bank-tangible-recovery-receipt"
REGISTRATION = "bank-expanded-acquisition-registration"
FDIC_INSTITUTIONS = "https://api.fdic.gov/banks/institutions"
GLACIER_EARNINGS = (r"Total income consisting of net interest income and non-interest income of the acquired "
                    r"(?:operations|branches)(?: of [A-Za-zÀ-ž -]+)? was approximately \$([\d,]+) and (?:the )?"
                    r"net (income|loss) was approximately \$([\d,]+) from ")


def caption(day):
    day = date.fromisoformat(day)
    return f"{day:%B} {day.day}, {day.year}"


def header(table, pattern):
    return [(left, right) for row in table[:6] for left, right, cell in row if re.fullmatch(pattern, cell, re.I)]


def column(table, pattern):
    fields = header(table, pattern)
    if len(fields) != 1:
        raise ValueError(f"Expected one original allocation column for {pattern}")
    return fields[0]


def numbers(row, span=None):
    values = []
    for i, (left, right, _) in enumerate(row[1:]):
        if span and (left < span[0] or right > span[1]):
            continue
        if parsed := SOURCE.TABLES.number(row[1:], i):
            values.append(parsed[0])
    return values


def amounts(table, pattern, span=None):
    return [(row[0][2], numbers(row, span)) for row in table if row and re.fullmatch(pattern, row[0][2], re.I)
            if numbers(row, span)]


def amount(table, pattern, span=None, default=None):
    values = amounts(table, pattern, span)
    if not values and default is not None:
        return default
    if len(values) != 1 or (span and len(values[0][1]) != 1) or values[0][1][-1] % 1:
        raise ValueError(f"Missing or ambiguous integer allocation figure for {pattern}")
    return int(values[0][1][-1])


def stated_equity(tables, review):
    if "equityTable" not in review:
        return None
    candidates = amounts(tables[review["equityTable"] - 1], review["equityRow"])
    index = review.get("equityNumericIndex", -1)
    values = {row[1][index] for row in candidates}
    if len(values) != 1 or next(iter(values)) % 1:
        raise ValueError(f"Missing or ambiguous statement of equity amount: {review['equityRow']}")
    value = int(next(iter(values)))
    return value if review.get("equityInDollars") else value * 1000


def allocate(tables, event, review):
    day = re.escape(caption(event["legalClosing"]))
    allocation = tables[review["allocationTable"] - 1]
    ticker = event["ticker"]
    stock_options = noncash_settlement = withholding = 0
    if ticker == "GBCI":
        span = column(allocation, rf".*{day}")
        share_label = r"Fair value of Company shares issued(?:, net of equity issuance costs)?"
        stock = amount(allocation, share_label, span)
        cash = amount(allocation, r"Cash consideration(?: for outstanding shares| or deposit premium paid)?", span)
        total = amount(allocation, r"Total fair value of consideration transferred", span)
        net = amount(allocation, r"Total identifiable net assets(?: \(liabilities\))?", span)
        signed_goodwill = amount(allocation, r"(?:(?:\(Bargain purchase gain\) )?Goodwill(?: \(bargain purchase gain\))? recognized"
                                 r"|Bargain purchase gain)", span)
        if amounts(allocation, "Bargain purchase gain", span):
            signed_goodwill = -abs(signed_goodwill)
        noncash_settlement = amount(allocation, r"Effective settlement of a pre-existing relationship", span, default=0)
        noncash_settlement += amount(allocation, r"Contingent consideration", span, default=0)
        assets = amount(allocation, r"Total identifiable assets acquired", span)
        liabilities = amount(allocation, r"Total liabilities assumed", span)
        minority = 0
        basis = amounts(allocation, share_label, span)[0][0]
    else:
        purchase = tables[review["considerationTable"] - 1]
        if len(header(allocation, rf"As of {day}")) != 1:
            raise ValueError(f"Acquisition date missing from original net-assets table: {event['counterparty']}")
        if ticker == "PNFP":
            span = column(allocation, r"As Recorded by Pinnacle Financial")
            stock = amount(purchase, r"Common stock issued")
            cash = sum(int(values[-1]) for _, values in amounts(
                purchase, r"(?:Non-equity consideration - Cash|Cash paid to (?:redeem common stock|common stockholders|exchange outstanding stock options))"))
            stock_options = amount(purchase, r"Fair value of stock options assumed", default=0)
            total = amount(purchase, r"Total consideration paid")
            signed_goodwill = amount(purchase, r"Goodwill")
            net = amount(purchase, r"(?:Preliminary )?Fair value of net assets assumed including estimated identifiable intangible assets")
            basis = "Common stock issued and any separately stated equity options"
        else:
            span = column(allocation, rf"As of {day}")
            stock = amount(purchase, r"Value of (?:FB Financial stock issued|stock consideration)")
            cash = amount(purchase, r"Total cash to be paid to Franklin(?:\(\d+\))?|"
                          r"Cash consideration for outstanding stock options and fractional shares")
            stock_options = amount(purchase, r"Fair value of replacement awards attributable to pre-combination service", default=0)
            withholding = -amount(purchase, r"Less: tax withholding on vested restricted stock awards, units and options(?:\(\d+\))?",
                                  default=0)
            total = amount(purchase, r"Total purchase price")
            signed_goodwill = amount(purchase, r"(?:Preliminary )?Goodwill resulting from merger")
            net = amount(purchase, r"(?:Preliminary )?Fair value of net assets acquired")
            basis = "Common stock issued after withholding and any separately stated pre-combination awards"
        if net != amount(allocation, r"Net assets acquired", span):
            raise ValueError("Purchase consideration and separately presented net assets differ")
        assets = amount(allocation, r"Total assets", span)
        liabilities = amount(allocation, r"Total liabilities(?: assumed)?", span)
        minority = amount(allocation, r"Noncontrolling interests?(?: acquired)?", span, default=0)
    intangible = amount(allocation, r"Core deposit(?: and other)? intangible(?: assets?)?(?:\s*\(\d+\)| \d+)?", span)
    booked = stated_equity(tables, review)
    return effects(stock=stock, cash=cash, withholding=withholding, equity_awards=stock_options,
                   other=noncash_settlement, total=total, net=net, signed_goodwill=signed_goodwill,
                   intangible=intangible, assets=assets, liabilities=liabilities, minority=minority,
                   booked_equity=booked, equity_basis=basis)


def effects(*, stock, cash, withholding, equity_awards, other, total, net, signed_goodwill, intangible,
            assets, liabilities, minority, booked_equity, equity_basis):
    if min(stock, cash, withholding, equity_awards, other, intangible, liabilities, assets, minority) < 0:
        raise ValueError("Purchase allocation contains a negative unsigned component")
    if stock + cash + withholding + equity_awards + other != total or net + signed_goodwill != total:
        raise ValueError("Purchase consideration or goodwill does not reconcile")
    if assets - liabilities - minority != net:
        raise ValueError(f"Identifiable assets do not reconcile: {assets} - {liabilities} - {minority} != {net}")
    goodwill = max(0, signed_goodwill)
    bargain = max(0, -signed_goodwill)
    issued_equity = booked_equity if booked_equity is not None else (stock + equity_awards) * 1000
    recognized = issued_equity - (goodwill + intangible - bargain) * 1000
    return {"purchaseConsiderationUsdThousands": total, "stockUsdThousands": stock,
            "cashPaidUsdThousands": cash, "stockTaxWithholdingUsdThousands": withholding,
            "equityAwardsUsdThousands": equity_awards, "preexistingRelationshipOrContingentUsdThousands": other,
            "identifiableAssetsUsdThousands": assets, "liabilitiesUsdThousands": liabilities,
            "noncontrollingInterestUsdThousands": minority, "netIdentifiableUsdThousands": net,
            "goodwillUsdThousands": goodwill, "bargainPurchaseGainUsdThousands": bargain,
            "nonservicingIntangiblesUsdThousands": intangible,
            "identifiedEquityIssuedUsd": issued_equity, "equityIssuedBasis": (
                "Separate filed statement of stockholders' equity" if booked_equity is not None else equity_basis),
            "equityIssuedMinusPurchaseNoteStockAndAwardsUsd": (
                issued_equity - (stock + equity_awards) * 1000 if booked_equity is not None else None),
            "identifiedTangibleBookContributionUsd": recognized,
            "completePurchaseContribution": other == 0}


def acquired_earnings(body, legal_closing, period):
    ending_date = r"([A-Z][a-z]+) (\d{1,2}), ((?:19|20)\d{2})"
    findings = {}
    pattern = GLACIER_EARNINGS + re.escape(caption(legal_closing)) + " to " + ending_date
    for match in re.finditer(pattern, body, re.I):
        month = SOURCE.TABLES.MONTHS[match[4].lower()]
        end = date(int(match[6]), month, int(match[5])).isoformat()
        if not legal_closing <= end <= period:
            raise ValueError("Acquired business earnings fall outside their stated period")
        income = int(match[1].replace(",", ""))
        net = int(match[3].replace(",", "")) * (-1 if match[2].lower() == "loss" else 1)
        value = {"start": legal_closing, "end": end, "totalNetInterestAndNoninterestIncomeUsd": income,
                 "netIncomeUsd": net, "disclosure": match[0]}
        if findings.setdefault(end, value) != value:
            raise ValueError("Conflicting original acquired-business earnings fragments")
    return list(findings.values())


def replay(directory, source_receipt=None):
    dependencies = {}

    def receipt(name):
        body, dependencies[name] = SOURCE.receipt(name)
        return body

    recovered, scope, funds, registration, tangible, known = (receipt(name) for name in (
        RECOVERED, BASE.SCOPE_NAME, BASE.FUNDAMENTALS_NAME, REGISTRATION, BASE.TANGIBLE_NAME, "bank-acquisition-receipt"))
    if (registration["schemaVersion"] != 1 or recovered["dependencySha256"][BASE.SCOPE_NAME] != dependencies[BASE.SCOPE_NAME]
            or scope["dependencySha256"][BASE.FUNDAMENTALS_NAME] != dependencies[BASE.FUNDAMENTALS_NAME]):
        raise ValueError("Filing registrations do not match the recovered history cohort")
    former = json.loads(source_receipt.read_text()) if source_receipt else None
    if former and former["dependencySha256"] != dependencies:
        raise ValueError("Replay does not match the frozen acquisition dependencies")
    original_sources = json.loads(SOURCE.archived(former["sources"])) if former else {
        **{row["source"]: row for row in json.loads(SOURCE.archived(tangible["documents"])).values()},
        **json.loads(SOURCE.archived(known["sources"])),
    }
    status = {(cohort["decisionAt"], row["cik"]): row for cohort in json.loads(SOURCE.archived(scope["detail"]))
              for row in cohort["cases"]}
    windows = [(cohort, row) for cohort in json.loads(SOURCE.archived(recovered["detail"]))
               for row in cohort["cases"] if row["additionalMatchedHistory"]]
    events = {}
    for cohort, row in windows:
        for entry in status[cohort["decisionAt"], row["cik"]]["fdicTransactions"]:
            identity = row["cik"], entry["transaction"]
            marker = (entry["effective"], entry["classification"], entry["participants"])
            if events.setdefault(identity, marker) != marker:
                raise ValueError(f"Regulatory event differs across formation dates: {identity}")

    certs = sorted({person["CERT"] for _, _, participants in events.values() for person in participants})
    institution_url = FDIC_INSTITUTIONS + "?" + urlencode({"filters": "CERT:(" + " OR ".join(map(str, certs)) + ")",
                                                          "fields": "CERT,NAME,NAMEHCR,ACTIVE,STALP,CITY",
                                                          "limit": "100", "format": "json"})
    institution_raw = SCOPE.SDI.load_body(former["fdicInstitutions"]) if former else (directory / "institutions.json").read_bytes()
    institution_json = json.loads(institution_raw)
    by_cert = {row["data"]["CERT"]: row["data"] for row in institution_json["data"]}
    if (sorted(by_cert) != certs or len(by_cert) != len(institution_json["data"]) or
            institution_json["totals"]["count"] != len(certs)):
        raise ValueError("FDIC institution lookup does not cover the registered charter participants")
    proof = SCOPE.pin_raw(institution_raw, institution_url)

    pins, reviewed = {}, {}

    @lru_cache(maxsize=3)
    def filing_docs(cik, access):
        indexed = BASE.catalog(funds["sources"][cik])
        form, period, filed, name = indexed[access]
        url = f"https://www.sec.gov/Archives/edgar/data/{int(cik)}/{access.replace('-', '')}/{name}"
        if form not in ("10-Q", "10-K") or BASE.accession(cik, url) != access:
            raise ValueError("Registration must select original SEC periodic filings")
        if url in original_sources:
            evidence = original_sources[url]
            raw = SOURCE.archived(evidence["compressedSha256"])
            if SOURCE.digest(raw) != evidence["originalSha256"] or evidence["source"] != url:
                raise ValueError(f"Original SEC source differs: {access}")
        elif not former:
            raw, compressed = SOURCE.stage_html(directory / f"{access}.html.gz")
            evidence = {"source": url, "originalSha256": SOURCE.digest(raw), "compressedSha256": compressed}
        else:
            raise ValueError(f"Historical replay lacks a pinned source for {access}")
        pins[url] = {key: evidence[key] for key in ("source", "originalSha256", "compressedSha256")}
        return ({"accession": access, "source": url, "form": form, "filingPeriod": period, "filed": filed},
                " ".join(SOURCE.NOTES.visible_blocks(raw)), SOURCE.TABLES.FilingTables(raw).tables)

    for event in registration["events"]:
        key = event["cik"], event["fdicTransaction"]
        effective, event_type, participants = events[key]
        cert = event["acquiredCertificate"]
        acquired = [person["CERT"] for person in participants if person["CHANGECODE"] in (221, 223)]
        expected_type = "reported-branch-purchase" if cert is None else "external-bank-combination"
        if (key in reviewed or effective != event["fdicEffective"] or event_type != expected_type or
                acquired != ([] if cert is None else [cert])):
            raise ValueError(f"FDIC participants or dates differ for {key}")
        history = []
        for version in event["reviews"]:
            filing, body, tables = filing_docs(event["cik"], version["accession"])
            if not event["legalClosing"] <= filing["filingPeriod"] <= filing["filed"] or not re.search(
                    event["filingIdentityAnchor"], body, re.I):
                raise ValueError(f"Original acquisition identity or filing date changed: {filing['accession']} {key}")
            figures = allocate(tables, event, version)
            earnings = acquired_earnings(body, event["legalClosing"], filing["filingPeriod"]) if event["ticker"] == "GBCI" else []
            history.append({**filing, **version, **figures, "reportedAcquiredBusinessEarnings": earnings})
        if not history:
            raise ValueError(f"Original acquisition source missing: {key}")
        reviewed[key] = {"cik": event["cik"], "fdicTransaction": key[1], "ticker": event["ticker"],
                         "counterparty": event["counterparty"], "legalClosing": event["legalClosing"],
                         "fdicEffective": effective, "classification": event_type,
                         "acquiredBankFdicRecord": by_cert[cert] if cert is not None else None, "versions": history}
    if reviewed.keys() != events.keys():
        raise ValueError("A regulatory scope event lacks a registered original purchase review")

    other_scope_events = defaultdict(list)
    for disclosure in registration["otherDisclosedScopeEvents"]:
        filing, body, _ = filing_docs(disclosure["cik"], disclosure["accession"])
        BASE.verify_anchors([body], {**disclosure, "source": filing["source"]})
        if disclosure["legalClosing"] > filing["filingPeriod"]:
            raise ValueError("Scope disclosure predates the closing")
        other_scope_events[disclosure["cik"]].append({**disclosure, **filing})

    detail, counts = [], Counter()
    for cohort, row in windows:
        scope_row = status[cohort["decisionAt"], row["cik"]]
        target = row["target"]["filing"]
        selected = []
        for regulatory in scope_row["fdicTransactions"]:
            event = reviewed[row["cik"], regulatory["transaction"]]
            if not cohort["formationPeriod"] < event["legalClosing"] <= cohort["targetPeriod"]:
                raise ValueError("The legal acquisition date falls outside the paired book-EPS window")
            version = BASE.newest_review(event["versions"], target["periodEnd"], target["filed"])
            fragments = {result["end"]: {**result, "source": vintage["source"], "filed": vintage["filed"]}
                         for vintage in sorted(event["versions"], key=lambda item: item["filed"])
                         if vintage["filed"] <= target["filed"] for result in vintage["reportedAcquiredBusinessEarnings"]
                         if result["end"] <= target["periodEnd"]}
            selected.append({"fdicTransaction": regulatory["transaction"], "throughTargetOriginal": version,
                             "availableAcquiredBusinessEarningsFragments": [fragments[key] for key in sorted(fragments)]})
        measured = [x["throughTargetOriginal"] for x in selected if x["throughTargetOriginal"]]
        supplementary = [disclosure for disclosure in other_scope_events[row["cik"]]
                         if cohort["formationPeriod"] < disclosure["legalClosing"] <= target["periodEnd"] and
                         disclosure["filed"] <= target["filed"]]
        identified = sum(version["identifiedTangibleBookContributionUsd"] for version in measured)
        change = row["target"]["tangibleCommonEquity"] - row["formation"]["tangibleCommonEquity"]
        closed = bool(selected) and len(measured) == len(selected) and all(
            version["completePurchaseContribution"] for version in measured)
        counts["additionalMatchedHistories"] += 1
        counts["historiesWithFdicEvents"] += bool(selected)
        counts["historiesWithEveryEventAllocatedAtTarget"] += bool(selected) and len(measured) == len(selected)
        counts["historiesWithAllFdicPurchaseDateContributionsResolved"] += closed
        counts["historiesWithExternalBankCombinations"] += scope_row["externalBankCombination"]
        counts["historiesWithOtherDisclosedScopeEvents"] += bool(supplementary)
        counts["historiesWithAcquiredBusinessEarningsFragments"] += any(x["availableAcquiredBusinessEarningsFragments"] for x in selected)
        detail.append({"decisionAt": cohort["decisionAt"], "ticker": row["ticker"], "cik": row["cik"],
                       "observedFiveYearTangibleBookChangeUsd": change, "identifiedPurchaseDateContributionsUsd": identified,
                       "changeLessIdentifiedPurchaseDateContributionsUsd": change - identified,
                       "allFdicPurchaseDateContributionsResolved": closed, "fdicEvents": selected,
                       "otherDisclosedScopeEvents": supplementary,
                       "comparableStandaloneEarningsUsd": None})
    return {"schemaVersion": 1, "mode": "expanded-original-bank-purchase-allocations", "dependencySha256": dependencies,
            "counts": {**counts, "reviewedFdicEvents": len(reviewed), "reviewedFilingVersions": sum(
                len(event["versions"]) for event in reviewed.values()),
                       "eventsWithAcquiredBusinessEarningsFragments": sum(
                           any(version["reportedAcquiredBusinessEarnings"] for version in event["versions"])
                           for event in reviewed.values())},
            "policy": "Tie purchase consideration to net identifiable assets and goodwill or bargain gain. Use the separate "
                      "statement of stockholders' equity where available and preserve differences from purchase-note equity. "
                      "Exclude post-closing movements and separately identified mortgage servicing from acquired intangible deductions. "
                      "Original acquired-business earnings fragments retain their filed periods. Comparable five-year standalone "
                      "earnings require an independent business-scope bridge.",
            "fdicInstitutions": proof, "sources": SOURCE.store(dict(sorted(pins.items()))),
            "events": SOURCE.store(list(reviewed.values())), "detail": SOURCE.store(detail)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, default=Path(".valuation-backtest/bank-roster/acquisition-recovery"))
    parser.add_argument("--source-receipt", type=Path)
    parser.add_argument("--output", type=Path, default=Path("research/valuation/bank-expanded-acquisition-receipt.json"))
    args = parser.parse_args()
    result = replay(args.directory, args.source_receipt)
    args.output.write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps(result["counts"], indent=2))
