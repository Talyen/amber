"""Reconcile acquisition scope and purchase-date effects for the expanded bank histories."""

import argparse
from collections import Counter, defaultdict
from functools import lru_cache
import importlib.util
import json
from pathlib import Path
import re
from urllib.parse import urlencode


def local_module(filename):
    spec = importlib.util.spec_from_file_location(filename, Path(__file__).with_name(filename + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


EXPANDED = local_module("valuation-research-bank-expanded-acquisitions")
ALIGNED = local_module("read-valuation-bank-common-equity")
BASE, SOURCE, SCOPE = EXPANDED.BASE, EXPANDED.SOURCE, EXPANDED.SCOPE
CREDIT = "bank-filing-scope-credit-capital-receipt"
EQUITY = "bank-filing-scope-equity-supplement-receipt"
REGISTRATION = "bank-filing-scope-acquisition-registration"
REMAINING = "bank-filing-scope-acquisition-remaining-registration"
BASELINE = "bank-filing-scope-acquisition-receipt"
BRANCH_SOD = "https://api.fdic.gov/banks/sod"
BRANCH_FIELDS = SCOPE.FIELDS + ",NAMEFULL,NAME,ADDRESS,CITY,STALP"
SOD_FIELDS = "YEAR,UNINUMBR,CERT,NAMEFULL,NAMEBR,ADDRESBR,CITYBR,STALPBR"
REMAINING_FIELDS = (
    "TRANSNUM,EFFDATE,PROCDATE,ORG_ROLE_CDE,UNINUM,CERT,FRM_CERT,ACQ_CERT,OUT_CERT,CHANGECODE,"
    "INSTNAME,FRM_INSTNAME,ACQ_INSTNAME,OUT_INSTNAME,OFF_NAME,OFF_PADDR,CHARTAGENT,FRM_CHARTAGENT,"
    "REGAGENT,FRM_REGAGENT,CLASS,FRM_CLASS"
)
WISCONSIN_STRUCTURE = "https://dfi.wi.gov/Pages/FinancialInstitutions/BankingSavingsInstitutions/2019StructureChanges.aspx"
ORIGINALS = {
    "bank-filing-scope-equity-rollforward-receipt": "sources",
    "bank-filing-scope-recovery-receipt": "documents",
    "bank-tangible-receipt": "documents",
    "bank-amortization-receipt": "documents",
}
FIELD_LABELS = {
    "stock": r"(?:Stock consideration|(?:CVBF )?common stock issued|Common stock issued and outstanding|"
             r"Common stock|Fair value of (?:common )?shares issued|Value of .*common stock issued)",
    "cash": r"(?:Cash consideration|Cash paid|Cash portion of consideration|Cash paid to shareholders|Cash transferred)",
    "other": r"Other consideration",
    "total": r"(?:Total (?:merger|purchase) consideration|Total consideration(?: paid)?|Total purchase price|Purchase price)",
    "net": r"(?:Net (?:identifiable )?assets acquired|Total fair value of identifiable net assets(?:, at fair value)?)",
    "assets": r"Total assets(?: acquired)?",
    "liabilities": r"Total liabilities(?: assumed)?",
    "goodwill": r"(?:Goodwill(?: recognized| resulting from merger)?|Bargain purchase gain)",
    "intangible": r"(?:Core deposit intangible(?:s| assets?)?|Other intangible assets|Intangible assets)",
}


def value_at(tables, allocation, field, locator):
    table_number = locator.get("table", allocation.get("table"))
    if not table_number or not 1 <= table_number <= len(tables):
        raise ValueError(f"Invalid original table for {field}: {table_number}")
    table = tables[table_number - 1]
    label = locator.get("label", FIELD_LABELS.get(field))
    if label is None:
        raise ValueError(f"Register the filed label for {field}")
    header = locator.get("column", allocation.get("column"))
    span = EXPANDED.column(table, header) if header else None
    matches = [(index, row, EXPANDED.numbers(row, span)) for index, row in enumerate(table, 1)
               if row and re.fullmatch(label, row[0][2], re.I)
               and (not locator.get("row") or index == locator["row"])]
    matches = [item for item in matches if item[2]]
    if len(matches) != 1:
        raise ValueError(f"Expected one original {field} row in table {table_number} for {label}")
    index, row, numbers = matches[0]
    if "valueIndex" in locator:
        value = numbers[locator["valueIndex"]]
    elif len(numbers) == 1:
        value = numbers[0]
    else:
        raise ValueError(f"Expected a single displayed amount for {field} in table {table_number}")
    if value != int(value):
        raise ValueError("Purchase allocation requires integer USD thousands")
    return {"table": table_number, "row": index, "label": row[0][2], "displayed": int(value),
            **({"headerSpan": list(span), "headerPattern": header} if span else {})}


def purchase_version(tables, review):
    fields = review["fields"]
    evidence = {field: [value_at(tables, review, field, loc) for loc in locators]
                for field, locators in fields.items()}
    values = {field: sum(item["displayed"] for item in parts) for field, parts in evidence.items()}
    goodwill, intangible = (values[field] for field in ("goodwill", "intangible"))
    if values.get("intangibleLiability", 0) < 0 or intangible < 0 or values.get("stock", 0) < 0:
        raise ValueError("Acquisition book adjustments must follow the signed statement labels")
    if review.get("bargainPurchase"):
        goodwill = -abs(goodwill)
    elif goodwill < 0:
        raise ValueError("Register a bargain purchase instead of reading negative goodwill as an asset")
    stock = values.get("stock", 0)
    booked = values.get("bookedEquity")
    reported_assets = values.get("assets")
    if review.get("assetsIncludeGoodwill"):
        reported_assets -= max(0, goodwill)
    if reported_assets is not None and ("liabilities" in values or review.get("noAssumedLiabilities")):
        liabilities = abs(values.get("liabilities", 0))
        net = reported_assets - liabilities - values.get("minority", 0)
        if "net" in values and net != values["net"]:
            raise ValueError("Identifiable net-assets subtotal disagrees with the asset and liability columns")
        total = values["total"]
        cash, awards, other = (values.get(field, 0) for field in ("cash", "awards", "other"))
        if review.get("stockIsAllConsideration"):
            stock = total
        if review.get("cashIsAllConsideration"):
            cash = total
        if review.get("considerationComponentsUnresolved"):
            if booked is None or net + goodwill != total:
                raise ValueError("Purchase allocation and separately filed equity must tie")
            result = {"basis": "reconciled-net-assets-and-recorded-equity", "purchaseConsiderationUsdThousands": total,
                      "netIdentifiableUsdThousands": net, "identifiedEquityIssuedUsd": booked * 1_000,
                      "goodwillUsdThousands": max(0, goodwill), "bargainPurchaseGainUsdThousands": max(0, -goodwill),
                      "nonservicingIntangiblesUsdThousands": intangible,
                      "identifiedTangibleBookContributionUsd": (booked - goodwill - intangible) * 1_000,
                      "completePurchaseContribution": False}
        else:
            result = EXPANDED.effects(stock=stock, cash=cash, withholding=values.get("withholding", 0),
                                      equity_awards=awards, other=other, total=total, net=net, signed_goodwill=goodwill,
                                      intangible=intangible, assets=reported_assets, liabilities=liabilities,
                                      minority=values.get("minority", 0), booked_equity=booked * 1_000 if booked is not None else None,
                                      equity_basis="Filed stock and equity award consideration")
            result["basis"] = "reconciled-exact-purchase-allocation"
    elif booked is not None or review.get("cashIsAllConsideration"):
        recognized = (booked or 0) - goodwill - intangible
        result = {"basis": "filed-equity-and-intangibles-only", "identifiedEquityIssuedUsd": (booked or 0) * 1_000,
                  "goodwillUsdThousands": max(0, goodwill), "bargainPurchaseGainUsdThousands": max(0, -goodwill),
                  "nonservicingIntangiblesUsdThousands": intangible, "identifiedTangibleBookContributionUsd": recognized * 1_000,
                  "completePurchaseContribution": False}
    else:
        raise ValueError("The acquisition needs an exact allocation or directly identified book components")
    if "intangibleLiability" in values:
        result["separatelyReportedIntangibleLiabilitiesUsdThousands"] = values["intangibleLiability"]
    return {**result, "originalRows": evidence}


def scope_disclosure(tables, review, basis):
    amounts = {}
    for name, locators in review.get("disclosedAmounts", {}).items():
        amounts[name] = [value_at(tables, review, name, locator) for locator in locators]
    return {"basis": basis, "identifiedTangibleBookContributionUsd": None, "disclosedAmountsUsdThousands": amounts}


def acquisition_scope(credit, scope, equity):
    by_window = {(formation["decisionAt"], row["cik"]): row for formation in scope for row in formation["cases"]}
    book = {(row["decisionAt"], row["cik"]): row["tangibleCommonEquityBridge"] for row in equity}
    events, histories = {}, []
    for row in credit:
        key = row["decisionAt"], row["cik"]
        scope_row = by_window[key]
        if book[key] is None:
            raise ValueError(f"The acquisition cohort lacks its verified book bridge: {key}")
        parties = {}
        for event in scope_row["fdicTransactions"]:
            identity = row["cik"], event["transaction"]
            record = {field: event[field] for field in ("effective", "classification", "participants", "linkedCertificates",
                                                       "reportedCertificatesBefore", "reportedCertificatesAfter")}
            if events.setdefault(identity, record) != record:
                raise ValueError(f"Frozen event differs across formation dates: {identity}")
            parties[identity] = event
        refs = {side: row["consolidatedCreditProvision"][side]["periodComponents"]["current"]["filing"]
                for side in ("formation", "target")}
        histories.append({"key": key, "ticker": row["ticker"], "events": parties, "filings": refs, "book": book[key]})
    return events, histories


def institution_records(events, raw):
    certs = sorted({party["CERT"] for event in events.values() for party in event["participants"] if party.get("CERT")})
    response = json.loads(raw)
    by_cert = {row["data"]["CERT"]: row["data"] for row in response["data"]}
    if sorted(by_cert) != certs or len(response["data"]) != len(certs) or response["totals"]["count"] != len(certs):
        raise ValueError("FDIC institution lookup needs one entry per frozen certificate")
    query = urlencode({"filters": "CERT:(" + " OR ".join(map(str, certs)) + ")",
                       "fields": "CERT,NAME,NAMEHCR,ACTIVE,STALP,CITY", "limit": "100", "format": "json"})
    return by_cert, SCOPE.pin_raw(raw, EXPANDED.FDIC_INSTITUTIONS + "?" + query)


def source_rows(raw, service, filters, fields, limit):
    response = json.loads(raw)
    meta = response["meta"]["parameters"]
    rows = [row["data"] for row in response["data"]]
    if (meta["filters"] != filters or meta["fields"] != fields or response["totals"]["count"] != len(rows)
            or len(rows) >= limit or len({row["ID"] for row in rows}) != len(rows)):
        raise ValueError("The FDIC response does not match the complete registered lookup")
    query = urlencode({"filters": filters, "fields": fields, "limit": str(limit), "format": "json"})
    return rows, SCOPE.pin_raw(raw, service + "?" + query)


def branch_ownership(events, raw_history, raw_sod):
    non_external = {transaction for (_, transaction), event in events.items()
                    if event["classification"] != "external-bank-combination"}
    history, history_pin = source_rows(
        raw_history, SCOPE.HISTORY, "TRANSNUM:(" + " OR ".join(map(str, sorted(non_external))) + ")", BRANCH_FIELDS, 400)
    unique = defaultdict(set)
    for row in history:
        if row["ORG_ROLE_CDE"] == "BR" and row["CHANGECODE"] == SCOPE.BRANCH_PURCHASE:
            unique[row["TRANSNUM"]].add(row["UNINUM"])
    identifiers = sorted(set().union(*unique.values()))
    filters = "YEAR:[2013 TO 2020] AND UNINUMBR:(" + " OR ".join(map(str, identifiers)) + ")"
    sod, sod_pin = source_rows(raw_sod, BRANCH_SOD, filters, SOD_FIELDS, 1000)
    by_identifier = defaultdict(dict)
    for row in sod:
        if row["UNINUMBR"] in identifiers and row["YEAR"] not in by_identifier[row["UNINUMBR"]]:
            by_identifier[row["UNINUMBR"]][row["YEAR"]] = row
        else:
            raise ValueError("Unexpected duplicate or unrelated SOD branch snapshot")
    result = {}
    for key, event in events.items():
        if event["classification"] != "reported-branch-purchase":
            continue
        found = []
        for identifier in sorted(unique[key[1]]):
            dated = sorted(by_identifier[identifier].values(), key=lambda item: item["YEAR"])
            before = [row for row in dated if f"{row['YEAR']}-06-30" < event["effective"]]
            after = [row for row in dated if f"{row['YEAR']}-06-30" >= event["effective"]]
            found.append({"uninum": identifier, "before": before[-1] if before else None, "after": after[0] if after else None})
        result[key] = found
    return result, {"branchHistory": history_pin, "branchSod": sod_pin}


def verify_branch_seller(entry, keys, events, branches):
    transferred = [(key, item) for key in keys for item in branches.get(key, ())]
    if (len({item["uninum"] for _, item in transferred}) != entry["expectedBranches"]
            or len(transferred) != entry["expectedBranches"] or any(
                not item["before"] or item["before"]["CERT"] != entry["branchSellerCertificate"]
                or not item["after"] or item["after"]["CERT"] not in events[key]["linkedCertificates"]
                for key, item in transferred)):
        raise ValueError(f"Original branch ownership does not tie to the filed transaction: {entry['counterparty']}")
    if entry.get("internalReorganization"):
        for key in keys:
            event = events[key]
            continuous = set(event["reportedCertificatesBefore"]) & set(event["reportedCertificatesAfter"])
            affected = {entry["branchSellerCertificate"], *event["linkedCertificates"]}
            if not affected <= continuous:
                raise ValueError("The internal branch transfer needs common ownership on both sides")


def regulatory_evidence(entries, raw_history, raw_state):
    ids = sorted({transaction for entry in entries for transaction in (
        *entry["fdicTransactions"], *entry.get("predecessorTransactions", []))})
    filters = "TRANSNUM:(" + " OR ".join(map(str, ids)) + ")"
    rows, history_pin = source_rows(raw_history, SCOPE.HISTORY, filters, REMAINING_FIELDS, 600)
    events = defaultdict(list)
    for row in rows:
        events[row["TRANSNUM"]].append(row)
    if set(events) != set(ids):
        raise ValueError("Regulatory follow-up must preserve every selected transaction")
    state = " ".join(SOURCE.NOTES.visible_blocks(raw_state))
    state_pin = SCOPE.pin_raw(raw_state, WISCONSIN_STRUCTURE)
    return events, state, {"remainingHistory": history_pin, "wisconsinStructure": state_pin}


def regulatory_version(entry, keys, events, followup, state, pins):
    kind = entry["regulatoryBasis"]
    observations = []
    for key in keys:
        event = events[key]
        rows = followup[key[1]]
        continuous = set(event["reportedCertificatesBefore"]) & set(event["reportedCertificatesAfter"])
        if event["effective"] != entry["legalClosing"] or any(row["EFFDATE"][:10] != event["effective"] for row in rows):
            raise ValueError(f"Regulatory dates do not tie to the review: {key}")
        if kind in ("continuing-charter-conversion", "wholly-owned-factoring-merger"):
            cert = entry["continuingCertificate"]
            matching = [row for row in rows if row["ORG_ROLE_CDE"] == "FI" and row["CHANGECODE"] == 820
                        and row["CERT"] == row["FRM_CERT"] == cert]
            if len(matching) != 1 or cert not in continuous:
                raise ValueError("The regulatory reorganization does not continue the same insured charter")
            if kind == "continuing-charter-conversion" and (
                    matching[0]["FRM_CHARTAGENT"], matching[0]["CHARTAGENT"],
                    matching[0]["FRM_REGAGENT"], matching[0]["REGAGENT"]) != ("STATE", "OCC", "FED", "OCC"):
                raise ValueError("The records do not show the registered state-to-national conversion")
            if len(rows) != len(matching):
                raise ValueError("The regulatory event has additional participants to review")
            observations.extend(matching)
            continue
        seller, buyer, office = (entry[field] for field in ("sellerCertificate", "buyerCertificate", "branch"))
        institution = [row for row in rows if row["ORG_ROLE_CDE"] == "FI" and row["CHANGECODE"] == SCOPE.BRANCH_PURCHASE
                       and row["OUT_CERT"] == seller and row["ACQ_CERT"] == row["CERT"] == buyer]
        purchase = [row for row in rows if row["ORG_ROLE_CDE"] == "BR" and row["UNINUM"] == office
                    and row["CHANGECODE"] == SCOPE.BRANCH_PURCHASE]
        if len(institution) != 1 or len(purchase) != 1 or buyer not in event["linkedCertificates"]:
            raise ValueError("Branch purchase identity does not tie to the FDIC event")
        observations.extend([*institution, *purchase])
        if kind == "external-branch-with-state-confirmation":
            if seller in continuous or not re.search(entry["stateEvidence"], state, re.I):
                raise ValueError("The state branch notice or external seller does not tie to the regulatory event")
            continue
        if not {seller, buyer} <= continuous:
            raise ValueError("Neither side of an internal transfer may enter or leave the parent scope")
        if kind == "internal-branch-transfer-after-acquisition":
            predecessor = [row for transaction in entry["predecessorTransactions"] for row in followup[transaction]
                           if row["ORG_ROLE_CDE"] == "BR" and row["CHANGECODE"] == 713
                           and row["UNINUM"] == office and row["CERT"] == seller
                           and row["EFFDATE"][:10] < event["effective"]]
            if len(predecessor) != 1 or predecessor[0]["OFF_PADDR"] != purchase[0]["OFF_PADDR"]:
                raise ValueError("The branch must tie to the earlier acquisition by office and address")
            observations.extend(predecessor)
        elif kind == "internal-branch-transfer-with-same-day-closing":
            closing = [row for row in rows if row["ORG_ROLE_CDE"] == "BR" and row["CHANGECODE"] == 721
                       and row["UNINUM"] == office and row["CERT"] == buyer]
            if len(closing) != 1:
                raise ValueError("The regulatory closure must match the acquired branch on the same date")
            observations.extend(closing)
        else:
            raise ValueError(f"Unknown regulatory branch review: {kind}")
    if not observations or not {key[1] for key in keys} <= {row["TRANSNUM"] for row in observations}:
        raise ValueError("Regulatory evidence omits a registered event")
    return {"accession": None, "filingPeriod": entry["legalClosing"],
            "filed": max(row["PROCDATE"][:10] for row in observations), "source": pins["remainingHistory"]["source"],
            "disclosureKind": "fdic-structure-records", "regulatoryBasis": kind, "regulatoryObservations": observations,
            "identifiedTangibleBookContributionUsd": None,
            "basis": "filed-internal-reorganization" if entry.get("internalReorganization") else "filed-external-branch-without-allocation",
            **({"stateConfirmation": pins["wisconsinStructure"]} if kind == "external-branch-with-state-confirmation" else {})}


def replay(directory, saved=None, *, remaining=False):
    hashes = {}

    def receipt(name):
        data, hashes[name] = SOURCE.receipt(name)
        return data

    credit, scope, equity, funds, registration = (receipt(name) for name in (
        CREDIT, BASE.SCOPE_NAME, EQUITY, BASE.FUNDAMENTALS_NAME, REGISTRATION))
    baseline = receipt(BASELINE) if remaining else None
    supplement = receipt(REMAINING) if remaining else {"reviewedTransactions": []}
    originals = {}
    for name, field in ORIGINALS.items():
        originals.update(json.loads(SOURCE.archived(receipt(name)[field])))
    if (registration["schemaVersion"] != 1 or credit["dependencySha256"][BASE.SCOPE_NAME] != hashes[BASE.SCOPE_NAME]
            or credit["dependencySha256"][BASE.FUNDAMENTALS_NAME] != hashes[BASE.FUNDAMENTALS_NAME]
            or equity["dependencySha256"]["bank-filing-scope-equity-rollforward-receipt"]
            != hashes["bank-filing-scope-equity-rollforward-receipt"]):
        raise ValueError("Acquisition sources differ from the frozen book and regulatory inputs")
    if saved and saved["dependencySha256"] != hashes:
        raise ValueError("The acquisition review does not use the same frozen sources")
    if remaining and supplement["schemaVersion"] != 1:
        raise ValueError("Unsupported supplemental acquisition registration")
    events, histories = acquisition_scope(*(json.loads(SOURCE.archived(row["detail"])) for row in (credit, scope, equity)))
    def raw_source(key, filename):
        pinned = saved if saved and key in saved else baseline
        return SCOPE.SDI.load_body(pinned[key]) if pinned and key in pinned else (directory / filename).read_bytes()

    raw = raw_source("fdicInstitutions", "institutions.json")
    institutions, fdic_pin = institution_records(events, raw)
    branches, branch_pins = branch_ownership(
        events, raw_source("branchHistory", "branch-history.json"), raw_source("branchSod", "branch-sod.json"))
    if remaining:
        followup, state, regulatory_pins = regulatory_evidence(supplement["reviewedTransactions"],
            raw_source("remainingHistory", "remaining-history.json"),
            raw_source("wisconsinStructure", "wisconsin-2019-structure.htm"))
    else:
        regulatory_pins = {}
    additional = {}

    @lru_cache(maxsize=4)
    def read_original(cik, access):
        form, period, filed, html = BASE.catalog(funds["sources"][cik])[access]
        source = f"https://www.sec.gov/Archives/edgar/data/{int(cik)}/{access.replace('-', '')}/{html}"
        if form not in ("10-K", "10-Q") or BASE.accession(cik, source) != access:
            raise ValueError(f"An acquisition review must use an original periodic filing: {access}")
        original = originals.get(access)
        if not original:
            if saved:
                original = saved["additionalOriginals"][access]
            else:
                found, ref = SOURCE.stage_html(directory / f"{access}.html.gz")
                original = {"source": source, "originalSha256": SOURCE.digest(found), "compressedSha256": ref}
            additional[access] = original
        if original["source"] != source:
            raise ValueError(f"Filing URL differs from the frozen catalog: {access}")
        doc = original.get("incorporatedExhibit", original)
        body = SOURCE.archived(doc["compressedSha256"])
        if SOURCE.digest(body) != doc["originalSha256"]:
            raise ValueError(f"Acquisition filing differs from the archived source: {access}")
        return {"accession": access, "filingPeriod": period, "filed": filed, "source": doc["source"],
                "originalSha256": doc["originalSha256"], "compressedSha256": doc["compressedSha256"]}, body, (
                    " ".join(SOURCE.NOTES.visible_blocks(body)))

    @lru_cache(maxsize=4)
    def original_tables(cik, access):
        _, body, _ = read_original(cik, access)
        return ALIGNED.aligned_tables(SOURCE.TABLES, body)

    groups, covered = [], {}
    for entry in [*registration["reviewedTransactions"], *supplement["reviewedTransactions"]]:
        cik = entry["cik"]
        keys = [(cik, transaction) for transaction in entry["fdicTransactions"]]
        if any(key not in events or key in covered for key in keys) or (not keys and not entry.get("nonFdic")):
            raise ValueError("Each reviewed regulatory event must belong to a single economic transaction")
        if keys and [events[key]["effective"] for key in keys] != entry["fdicEffectiveDates"]:
            raise ValueError("Registered effective dates must match the original regulatory archive")
        if not keys and entry.get("internalReorganization"):
            raise ValueError("An internal regulatory reorganization requires its frozen event identities")
        if "branchSellerCertificate" in entry:
            verify_branch_seller(entry, keys, events, branches)
        for key in keys:
            covered[key] = entry
        versions = []
        for review in entry["versions"]:
            filing, _, text = read_original(cik, review["accession"])
            if not entry["legalClosing"] <= filing["filingPeriod"] <= filing["filed"] or not all(
                    re.search(anchor, text, re.I) for anchor in review["anchors"]):
                raise ValueError(f"Original transaction identity or filing chronology differs: {entry['counterparty']}")
            basis = ("filed-internal-reorganization" if entry.get("internalReorganization") else entry.get("scopeDisclosure"))
            tables = original_tables(cik, review["accession"]) if not basis or review.get("disclosedAmounts") else []
            evidence = scope_disclosure(tables, review, basis) if basis else purchase_version(tables, review)
            versions.append({**filing, **evidence, "identityEvidence": review["anchors"]})
        if entry.get("regulatoryBasis"):
            reviewed = regulatory_version(entry, keys, events, followup, state, regulatory_pins)
            if not versions:
                versions.append(reviewed)
            else:
                for version in versions:
                    version["regulatoryConfirmation"] = reviewed
        if not versions:
            raise ValueError(f"Reviewed transaction has no original filing: {entry['counterparty']}")
        groups.append({key: value for key, value in entry.items() if key != "versions"} | {"versions": versions})

    output, counts = [], Counter()
    for history in histories:
        decision, cik = history["key"]
        ticker, observed = history["ticker"], history["book"]["changeInTangibleCommonEquityUsd"]
        formation, target = (history["filings"][side] for side in ("formation", "target"))
        present = set(history["events"])
        selected, unresolved, excluded = [], [], []
        for group in groups:
            if group["cik"] != cik:
                continue
            keys = {(cik, event) for event in group["fdicTransactions"]}
            if (not keys and not group.get("nonFdic")) or (keys and not keys & present):
                continue
            close = group["legalClosing"]
            if not formation["periodEnd"] < close <= target["periodEnd"]:
                if keys:
                    excluded.append({"fdicTransactions": group["fdicTransactions"], "legalClosing": close,
                                     "status": "filed-closing-outside-book-window"})
                present.difference_update(keys)
                continue
            chosen = BASE.newest_review(group["versions"], target["periodEnd"], target["filed"])
            if not chosen:
                if keys:
                    unresolved.append({"fdicTransactions": group["fdicTransactions"], "status": "allocation-unavailable-by-target-filing"})
                present.difference_update(keys)
                continue
            if keys and not keys <= set(history["events"]):
                raise ValueError("A grouped transaction includes only some regulatory records in the same legal window")
            present.difference_update(keys)
            selected.append({"counterparty": group["counterparty"], "legalClosing": close,
                             "closingDateBasis": group.get("closingDateBasis", "original-securities-filing"),
                             "fdicTransactions": group["fdicTransactions"], **chosen})
            if chosen["identifiedTangibleBookContributionUsd"] is None and chosen["basis"] != "filed-internal-reorganization":
                unresolved.append({"fdicTransactions": group["fdicTransactions"], "status": "purchase-book-effect-unavailable"})
        unresolved.extend({"fdicTransactions": [key[1]], "status": "original-transaction-review-pending"}
                          for key in sorted(present))
        purchased = [event for event in selected if event["identifiedTangibleBookContributionUsd"] is not None]
        measured = sum(event["identifiedTangibleBookContributionUsd"] for event in purchased)
        counts["historiesReviewed"] += 1
        counts["historiesWithFdicEvents"] += bool(history["events"])
        counts["historiesWithFiledPurchaseContributions"] += bool(purchased)
        counts["historiesWithRegulatoryEventsOutsideLegalWindow"] += bool(excluded)
        counts["historiesWithEveryFlaggedPurchaseFullyReconciled"] += bool(purchased) and not unresolved and all(
            result["completePurchaseContribution"] for result in purchased)
        output.append({"decisionAt": decision, "cik": cik, "ticker": ticker, "bookChangeUsd": observed,
                       "identifiedPurchaseDateBookContributionUsd": measured, "bookChangeLessIdentifiedContributionUsd": observed - measured,
                       "originalPurchaseDisclosuresByTarget": selected, "unresolvedRegulatoryEvents": unresolved,
                       "regulatoryEventsWithLegalClosingOutsideWindow": excluded})
    counts["distinctFdicEvents"] = len(events)
    counts["distinctFdicEventsLinkedToReviewedFilings"] = sum(bool(entry["versions"]) for entry in covered.values())
    counts["distinctEconomicTransactionsReviewed"] = len(groups)
    if remaining:
        counts["distinctFdicEventsWithReviewedScope"] = len(covered)
    registry = []
    for (cik, transaction), event in sorted(events.items()):
        registry.append({"cik": cik, "transaction": transaction, **event,
                         "fdicInstitutions": [institutions[p["CERT"]] for p in event["participants"] if p.get("CERT")],
                         **({"branchOwnership": branches[cik, transaction]} if (cik, transaction) in branches else {}),
                         "economicTransaction": covered[(cik, transaction)]["counterparty"] if (cik, transaction) in covered else None})
    return {"schemaVersion": 1, "mode": ("filing-scope-bank-purchase-date-regulatory-supplement" if remaining
                                        else "filing-scope-bank-purchase-date-evidence"), "dependencySha256": hashes,
            "policy": "Keep regulatory effective dates and original filed closing dates. Link reviewed regulatory records "
                      "to a single economic transaction and keep observed book changes on the original matched cohort. "
                      "Choose only purchase versions available by the target period and filing date. "
                      "Use exact stock, goodwill, and non-servicing intangible balances where proved. Reconcile the full "
                      "purchase allocation separately. Retain internal reorganizations, other scope events, and sources still pending.",
            "fdicInstitutions": fdic_pin, **branch_pins, **regulatory_pins,
            "additionalOriginals": additional, "counts": dict(counts),
            "eventRegistry": SOURCE.store(registry), "transactionReviews": SOURCE.store(groups), "detail": SOURCE.store(output)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, default=Path(".valuation-backtest/bank-roster/filing-scope-acquisitions"))
    parser.add_argument("--source-receipt", type=Path)
    parser.add_argument("--remaining", action="store_true")
    parser.add_argument("--output", type=Path, default=Path("research/valuation/bank-filing-scope-acquisition-receipt.json"))
    args = parser.parse_args()
    result = replay(args.directory, json.loads(args.source_receipt.read_text()) if args.source_receipt else None,
                    remaining=args.remaining)
    args.output.write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps(result["counts"], indent=2))
