"""Verify catalog Item 2.01 notices and replay reviewed acquisition-date book effects."""

import argparse
from collections import Counter, defaultdict
from functools import lru_cache
import importlib.util
import json
from pathlib import Path
import re


HERE = Path(__file__).resolve()
SPEC = importlib.util.spec_from_file_location("bank_scope", HERE.with_name("valuation-research-bank-scope.py"))
SCOPE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SCOPE)
SOURCE = SCOPE.SOURCE
SCOPE_NAME = "bank-outcome-scope-receipt"
TANGIBLE_NAME = "bank-tangible-receipt"
REGISTER = "bank-acquisition-registration"
FUNDAMENTALS_NAME = "bank-fundamentals-freeze"
AMORTIZATION_NAME = "bank-amortization-receipt"
ITEM = re.compile(r"^item\s*([1-9]\.\d{2})(?!\d|[.,]\d)(?:\s|[.\-–—:]|$)", re.I)
ACQUISITION_TITLE = re.compile(
    r"^item\s*2\.01[\s.\-–—:]*(?:completion of (?:an )?acquisition (?:or|for) disposition of assets[.]?)?$", re.I,
)
SIGNATURE = re.compile(r"^signatures?\.?$", re.I)
CROSS_REFERENCE = re.compile(r"^.{0,240}\bItem\s+1\.01\b.{0,120}\bincorporated\b", re.I)
SEC_DOCUMENT = re.compile(r"https://www\.sec\.gov/Archives/edgar/data/(\d+)/(\d{18})/[A-Za-z0-9_.-]+")


def body_items(blocks):
    blocks = list(blocks)
    for index in range(len(blocks) - 1):
        if blocks[index].casefold() == "item":
            blocks[index + 1] = f"Item {blocks[index + 1]}"
    signatures = [index for index, block in enumerate(blocks) if SIGNATURE.fullmatch(block)]
    limit = signatures[-1] if signatures else len(blocks)
    headings = [(i, match[1]) for i, block in enumerate(blocks[:limit])
                if (match := ITEM.match(block)) and (match[1] != "2.01" or ACQUISITION_TITLE.fullmatch(block))]
    sections = []
    for (index, code), (end, _) in zip(headings, headings[1:] + [(limit, "")]):
        if code != "2.01":
            continue
        start = index + 1
        if start < end and re.match(r"^completion of (?:an )?acquisition or disposition", blocks[start], re.I):
            start += 1
        section = " ".join(blocks[start:end])
        sections.append({"heading": blocks[index][:160], "bodySha256": SOURCE.digest(section.encode()),
                         "bodyCharacters": len(section), "item101CrossReference": bool(CROSS_REFERENCE.search(section))})
    if sections:
        status = "primary-item-present"
    elif headings and signatures:
        status = "catalog-item-absent-from-primary"
    else:
        status = "primary-structure-unresolved"
    return {"status": status, "visibleItems": sorted({code for _, code in headings}), "sections": sections}


def accession(cik, url):
    match = SEC_DOCUMENT.fullmatch(url)
    if not match or match[1] != str(int(cik)):
        raise ValueError(f"Invalid original filing path {cik}, {url}")
    access = match[2]
    return f"{access[:10]}-{access[10:12]}-{access[12:]}"


def verify_anchors(blocks, review):
    body = " ".join(blocks)
    for pattern in review["anchors"]:
        if not re.search(pattern, body, re.I):
            raise ValueError(f"Missing original filing evidence {review['source']}: {pattern}")


def purchase_effect(amounts):
    total, equity, cash, other, net, goodwill, intangibles = (
        amounts[key] for key in ("total", "commonEquity", "buyerCash", "otherConsideration",
                                 "netIdentifiable", "goodwill", "nonservicingIntangibles"))
    reported_equity = amounts.get("separatelyReportedEquity", equity)
    if any(type(number) is not int or number < 0
           for number in (total, equity, cash, other, net, goodwill, intangibles, reported_equity)):
        raise ValueError("Purchase allocations must use nonnegative integer USD thousands")
    if equity + cash + other != total or net + goodwill != total:
        raise ValueError("Purchase consideration and fair-value allocation do not reconcile")
    effect = equity - goodwill - intangibles
    if effect != net - intangibles - cash - other:
        raise ValueError("Tangible common equity paths disagree")
    return {
        "purchaseNoteEquityLessGoodwillAndIntangiblesUsdThousands": effect,
        "acquisitionDateTangibleCommonEquityEffectUsdThousands": effect if other == 0 and reported_equity == equity else None,
    }


def newest_review(reviews, target_period, target_filed):
    eligible = [review for review in reviews if review["filingPeriod"] <= target_period and
                review["filed"] <= target_filed]
    return max(eligible, key=lambda review: (review["filingPeriod"], review["filed"]), default=None)


def book_change(positions, bridge):
    if any(positions[side]["status"] != "reconciled" for side in ("formation", "target")):
        raise ValueError("Expected tangible common equity at both verified endpoints")
    start, end = (positions[side]["tangibleCommonEquity"] for side in ("formation", "target"))
    known = sum(review["acquisitionDateTangibleCommonEquityEffectUsdThousands"] * 1000 for review in bridge)
    return {"formationTangibleCommonEquityUsd": start, "targetTangibleCommonEquityUsd": end,
            "observedFiveYearChangeUsd": end - start, "identifiedPurchaseDateEffectsUsd": known,
            "observedChangeLessIdentifiedPurchaseDateEffectsUsd": end - start - known}


def catalog(registrant):
    filings = {}
    for name, ref in registrant.items():
        if not (name.startswith(("submissions", "CIK")) and name.endswith(".gz")):
            continue
        data = json.loads(SOURCE.archived(ref))
        if "filings" in data:
            data = data["filings"]["recent"]
        fields = ("accessionNumber", "form", "reportDate", "filingDate", "primaryDocument")
        for access, *row in zip(*(data[field] for field in fields)):
            if filings.setdefault(access, row) != row:
                raise ValueError(f"Conflicting SEC dates or source paths: {access}")
    return filings


def run(args):
    scope, scope_digest = SOURCE.receipt(SCOPE_NAME)
    tangible, tangible_digest = SOURCE.receipt(TANGIBLE_NAME)
    fund, fund_digest = SOURCE.receipt(FUNDAMENTALS_NAME)
    amortization, amortization_digest = SOURCE.receipt(AMORTIZATION_NAME)
    register, register_digest = SOURCE.receipt(REGISTER)
    if (scope["dependencySha256"][TANGIBLE_NAME] != tangible_digest or
            scope["dependencySha256"][FUNDAMENTALS_NAME] != fund_digest or register["schemaVersion"] != 1):
        raise ValueError("Acquisition inputs differ from the frozen scope or registered format")
    deps = {SCOPE_NAME: scope_digest, TANGIBLE_NAME: tangible_digest, FUNDAMENTALS_NAME: fund_digest,
            AMORTIZATION_NAME: amortization_digest, REGISTER: register_digest}
    cohorts = json.loads(SOURCE.archived(scope["detail"]))
    tangible_rows = {(c["decisionAt"], row["cik"]): row
                     for c in json.loads(SOURCE.archived(tangible["detail"])) for row in c["cases"]}
    existing = {}
    for receipt in (tangible, amortization):
        for doc in json.loads(SOURCE.archived(receipt["documents"])).values():
            existing[doc["source"]] = doc
            if doc.get("incorporatedExhibit"):
                exhibit = doc["incorporatedExhibit"]
                existing[exhibit["source"]] = exhibit
    sources = {}
    replay = json.loads(args.source_receipt.read_text()) if args.source_receipt else None
    if replay and deps != replay["dependencySha256"]:
        raise ValueError("Archived acquisition dependencies differ")
    replay_sources = json.loads(SOURCE.archived(replay["sources"])) if replay else {}

    @lru_cache(maxsize=4)
    def original(access, url):
        if replay:
            source = replay_sources[url]
            raw = SOURCE.archived(source["compressedSha256"])
        elif url in existing:
            source = existing[url]
            raw = SOURCE.archived(source["compressedSha256"])
        else:
            raw, checksum = SOURCE.stage_html(args.directory / (access + ".html.gz"))
            source = {"source": url, "originalSha256": SOURCE.digest(raw), "compressedSha256": checksum}
        if source["source"] != url or SOURCE.digest(raw) != source["originalSha256"]:
            raise ValueError(f"Original filing identity or digest differs: {access}")
        sources[url] = {key: source[key] for key in ("source", "originalSha256", "compressedSha256")}
        return SOURCE.NOTES.visible_blocks(raw)

    @lru_cache(maxsize=None)
    def filing_catalog(cik):
        return catalog(fund["sources"][cik])

    def periodic_source(cik, review, *, exhibit=False):
        url = review["source"]
        access = accession(cik, url)
        form, period, filed, document = filing_catalog(cik)[access]
        if (form not in ("10-Q", "10-K") or (period, filed) != (review["filingPeriod"], review["filed"]) or
                (not exhibit and url.rsplit("/", 1)[1] != document) or (exhibit and url not in existing)):
            raise ValueError(f"Registered vintage differs from SEC catalog: {access}")
        verify_anchors(original(access, url), review)
        return access

    events, by_transaction = {}, defaultdict(set)
    notices, notice_windows = {}, Counter()
    for cohort in cohorts:
        for row in cohort["cases"]:
            for event in row["fdicTransactions"]:
                by_transaction[row["cik"], event["transaction"]].add(event["effective"])
            for notice in row["secItem201Filings"]:
                access = notice["accession"]
                if accession(row["cik"], notice["source"]) != access or notices.setdefault(access, notice) != notice:
                    raise ValueError(f"Conflicting original notice identity: {access}")
                notice_windows[access] += 1
    findings = {}
    for access, notice in sorted(notices.items()):
        filing = original(access, notice["source"])
        findings[access] = {**notice, **body_items(filing), "issuerWindows": notice_windows[access]}

    for registered in register["events"]:
        row = {**registered, "reviews": []}
        cik, transaction = row["cik"], row["fdicTransaction"]
        if (cik, transaction) in events or by_transaction[cik, transaction] != {row["fdicEffective"]}:
            raise ValueError(f"Registered event differs from frozen FDIC data: {transaction}")
        seen = set()
        for review in registered["reviews"]:
            access = periodic_source(cik, review)
            if access in seen or not row["legalClosing"] <= review["filingPeriod"] <= review["filed"]:
                raise ValueError(f"Invalid filed purchase allocation vintage: {access}")
            seen.add(access)
            for support in review.get("supportingExhibits", []):
                periodic_source(cik, support, exhibit=True)
                if support["filed"] > review["filed"]:
                    raise ValueError(f"Purchase allocation relies on a later exhibit: {access}")
            effects = purchase_effect(review["amountsUsdThousands"]) if "amountsUsdThousands" in review else {}
            row["reviews"].append({**review, "accession": access, **effects})
        events[cik, transaction] = row

    for access, review in register["noticeReviews"].items():
        notice = findings[access]
        if notice["status"] != review["primaryStatus"]:
            raise ValueError(f"Reviewed primary notice status changed: {access}")
        verify_anchors(original(access, notice["source"]), review)
        notice["transactionReview"] = review

    related = defaultdict(list)
    for review in register["otherDisclosedEvents"]:
        access = periodic_source(review["cik"], review)
        related[review["cik"]].append({**review, "accession": access})

    detail, coverage = [], Counter()
    for cohort in cohorts:
        cases = []
        for case in cohort["cases"]:
            decision, cik = cohort["decisionAt"], case["cik"]
            accessions = [row["accession"] for row in case["secItem201Filings"]]
            transactions = [row["transaction"] for row in case["fdicTransactions"]]
            primary_item = any(findings[access]["status"] == "primary-item-present" for access in accessions)
            coverage["issuerWindows"] += 1
            coverage["windowsWithCatalogSignal"] += bool(accessions)
            coverage["windowsWithPrimaryItem"] += primary_item
            eligible = case["tangibleEarningsAndBankLinks"] or case["reviewedShareBasis"] is not None
            if not eligible or not (accessions or transactions):
                continue
            positions = tangible_rows.get((decision, cik), {})
            target = positions.get("target", {}).get("filing")
            if target is None and case["reviewedShareBasis"]:
                target = case["reviewedShareBasis"]["target"]["filing"]
            supplemental = [review for review in related[cik] if target and review["filed"] <= target["filed"] and
                            cohort["formationFiscalPeriod"] < review["eventPeriodEnd"] <= cohort["targetFiscalPeriod"]]
            bridge = {}
            for transaction in transactions:
                event = events.get((cik, transaction))
                if event is None or target is None:
                    continue
                review = newest_review(event["reviews"], target["periodEnd"], target["filed"])
                if review is not None:
                    bridge[str(transaction)] = review
            fully_measured = bool(transactions) and all(str(transaction) in bridge and
                bridge[str(transaction)].get("acquisitionDateTangibleCommonEquityEffectUsdThousands") is not None
                for transaction in transactions)
            has_tangible_pair = case["tangibleEarningsAndBankLinks"]
            book = book_change(positions, bridge.values()) if has_tangible_pair and fully_measured else None
            coverage["reviewedWindowsWithScopeSignals"] += 1
            coverage["reviewedWindowsWithAllFlaggedFdicBookEffects"] += fully_measured
            coverage["tangiblePairsWithAllFlaggedFdicBookEffects"] += book is not None
            cases.append({"cik": cik, "ticker": case["ticker"], "target": target, "noticeAccessions": accessions,
                          "fdicTransactions": transactions, "asFiledTransactionReviews": bridge,
                          "otherDisclosedEvents": supplemental,
                          "tangibleEarningsAndBankLinks": has_tangible_pair,
                          "allFlaggedFdicBookEffectsReconciled": fully_measured,
                          "tangibleBookChange": book,
                          "comparableStandaloneEarnings": None})
        detail.append({"decisionAt": cohort["decisionAt"], "cases": cases})

    return {
        "schemaVersion": 1, "mode": "original-bank-acquisition-review", "dependencySha256": deps,
        "counts": {**coverage, "catalogAccessions": len(notices), "catalogOccurrences": sum(notice_windows.values()),
                   "primaryNoticeStatus": dict(sorted(Counter(row["status"] for row in findings.values()).items())),
                   "primaryNoticesWithItem101CrossReference": sum(
                       any(section["item101CrossReference"] for section in row.get("sections", []))
                       for row in findings.values()),
                   "registeredFdicTransactions": len(events)},
        "sources": SOURCE.store(dict(sorted(sources.items()))), "notices": SOURCE.store(findings),
        "events": SOURCE.store(list(events.values())), "detail": SOURCE.store(detail),
        "policy": "Item headings corroborate catalog metadata. The original dated acquisition notes support the booked "
                  "purchase-date effects by reported vintage. The measured figures leave subsequent movements and "
                  "comparable standalone earnings unresolved. Untagged events and incomplete SEC history remain open.",
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, default=Path(".valuation-backtest/bank-roster/scope"))
    parser.add_argument("--source-receipt", type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    report = run(args)
    args.output.write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report["counts"], sort_keys=True))
