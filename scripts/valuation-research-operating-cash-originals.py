"""Reconcile operating and acquisition cash from the frozen annual source reports."""

import argparse
from collections import Counter, defaultdict
from concurrent.futures import ProcessPoolExecutor
from decimal import Decimal
import json
from pathlib import Path
import re
import runpy


ARCHIVE = runpy.run_path(str(Path(__file__).with_name("valuation-research-operating-cash-archive.py")))
STATEMENTS = ARCHIVE["STATEMENTS"]
INPUT = ARCHIVE["INPUTS"]
ORIGINALS = "operating-cash-originals-receipt"
FLATTENED = "cash-statement-input-receipt"
SCOPE = "scope-event-receipt"
DOLLARS_PER_MILLION = Decimal(1_000_000)
CASH_TOTALS = {kind: re.compile(
    r"(?:net )?cash (?:flows? )?(?:provided(?: \(used\))? (?:by|from|for)|(?:\(used\)/provided|\(used\) provided) by|"
    r"used (?:in|by|for)|provided by \(used in\)|from) " + suffix + r"(?: from continuing operations)?$", re.I)
    for kind, suffix in (("operating", r"(?:operations|operating activities)"),
                         ("investing", r"investing(?: activities)?"), ("financing", r"financing(?: activities)?"))}
RECOVERED_CASH_TOTALS = {kind: re.compile(
    r"(?:net )?cash(?: flows?)?(?:[ ()/]+(?:provided|required|used|from|by|in|for))*(?:[ ()/]+| [-\u2014] )"
    + suffix + r"$", re.I)
    for kind, suffix in (("operating", r"(?:operations|operating activities)"), ("investing", r"investing(?: activities)?"),
                         ("financing", r"financing(?: activities)?"))}
RECOVERED_NET_INCOME = re.compile(
    r"(?:consolidated )?net (?:loss|earnings|income)(?: [-\u2014])? "
    r"(?:including|attributable to the controlling and) noncontrolling interests?$", re.I)
ADJUSTED_YEAR = re.compile(r"(20\d{2}|19\d{2})\s*\((?:as adjusted|as restated)\)", re.I)
DAYS_ENDED = re.compile(r"\b(\d{1,3}) days ended\b", re.I)
ADJUSTMENT_SUBTOTAL = re.compile(r"(?:subtotal|total adjustments)", re.I)
ADJUSTED_PROFIT = re.compile(r"net earnings adjusted for non[- ]cash charges to operations", re.I)
NET_INCOME = re.compile(
    r"(?:consolidated )?net (?:\((?:income|loss)\) )?(?:income|earnings|loss)"
    r"(?: \((?:income|loss|deficit)\))?(?: from continuing operations|, including earnings attributable to "
    r"redeemable and noncontrolling interests)?$", re.I)
WORKING_HEADING = re.compile(
    r"(?:summary of cash flow effects of )?(?:(?:(?:cash flows?|cash provided by \(used in\)|net cash (?:from|used in))\s+(?:from\s+)?|"
    r"(?:increase|decrease) in )?(?:changes in |cash effects of changes in )?(?:(?:current|operating|certain|other) )?"
    r"assets and liabilities|(?:changes in )?(?:net |operating )?working capital)"
    r"(?:\s*[,;(]?\s*(?:(?:net of|excluding) (?:(?:the )?effects? of )?(?:business )?(?:acquisitions|divestitures|"
    r"dispositions)(?:,? (?:and|or) (?:divestitures|dispositions|acquisitions))?|net)\)?)?$", re.I)
WORKING_AGGREGATE = re.compile(
    r"(?:\((?:increase|decrease)\) )?(?:increase|decrease)(?: \((?:increase|decrease)\))? in "
    r"(?:net |operating )?(?:working )?capital$", re.I)
ACQUISITIONS = re.compile(
    r"(?:(?:payments? for|cash paid for|purchases? of) )?(?:business acquisitions?|(?:business )?acquisitions?|"
    r"acquisitions? of (?:businesses|a business|business combinations))(?:,? \(?(?:net of cash acquired|net)\)?)?$", re.I)
RECOVERED_ACQUISITIONS = re.compile(
    r"(?:acquisition of business|purchases of restaurant businesses)(?:,? \(?net of cash acquired\)?)?$", re.I)
MIXED_DISPOSAL = re.compile(r"sales of restaurant businesses and property$", re.I)
DISPOSALS = re.compile(
    r"(?:cash )?proceeds from (?:the )?(?:sale(?:s)? of business(?:es)?|divestitures?|dispositions? of business(?:es)?)"
    r"(?:,? \(?(?:net of cash sold|net)\)?)?$", re.I)
DISCONTINUED = re.compile(r"^(?:net )?cash.+(?:discontinued operations|discontinued businesses)$", re.I)
ASSET = re.compile(
    r"(?:trade (?:and other )?receivables?|accounts receivables?(?:,? net)?|"
    r"receivables?(?:,? net)?|(?:(?:merchandise |merchandise and other )?inventor(?:y|ies))(?:,? net of advances and progress billings)?|"
    r"prepaid (?:expenses?|costs?)|contract assets?)$", re.I)
LIABILITY = re.compile(
    r"(?:accounts? payable(?: and accrued (?:expenses|liabilities))?|trade (?:accounts )?payables?|"
    r"accrued (?:expenses|compensation|payroll(?: and benefits)?)|"
    r"(?:deferred|unearned) (?:revenues?|income)|customers?'? advances?|contract liabilities|"
    r"advances and billings in excess of related costs)$", re.I)
CHANGE = re.compile(
    r"^(?:(?:changes? in|(?:increase|decrease)(?: \((?:increase|decrease)\))? in|"
    r"change in (?:the value of )?)\s+)", re.I)
TAX_AND_FINANCING = re.compile(
    r"\b(?:(?:income|deferred|withholding) tax(?:es)?|share[- ]based .{0,24}tax benefits?|"
    r"tax benefits? (?:from|associated with) (?:share|stock)[- ]based|"
    r"financ(?:ing|e) receivables?|customer financing|loan (?:and lease )?(?:receivables?|losses)|"
    r"interest (?:paid|payable|receivable|expense|income)|derivatives?|pension|post[- ]?retirement|"
    r"non[- ]?current (?:assets|liabilities)|long[- ]term (?:assets|liabilities))\b", re.I)
NONCASH = re.compile(
    r"^(?:depreciation|amortization|share[- ]based|stock[- ]based|asset impairment|"
    r"(?:goodwill|investment|investment/asset|net asset) impairment|"
    r"other non[- ]?cash|(?:net )?(?:gains?|loss(?:es)?|\((?:gains?|loss(?:es)?)\))"
    r"(?:\s*[/ ]?\(?\s*(?:gains?|loss(?:es)?)\s*\)?)? (?:on|from) (?:asset )?(?:sale|disposal|disposition|divestiture|"
    r"extinguishment|remeasurement)|impairment charge|divestitures? (?:loss|gain)|"
    r"provision for (?:doubtful accounts|credit losses)|net unrealized and realized \(gains\) and losses|"
    r"(?:after-tax earnings|distributions of earnings) from joint ventures|equity companies['’] earnings|"
    r"equity earnings from equity method investments)", re.I)
UNKNOWN_BASIS = re.compile(r"\b(?:foreign (?:currency|exchange)|currency translations?|exchange rate|"
                           r"restructuring|long[- ]term|financing|tax|derivatives?)\b", re.I)
ACQUISITION_RELATED = re.compile(r"\b(?:acquisitions?|business combinations?|divestitures?|disposed businesses)\b", re.I)
OTHER_CAPEX = re.compile(r"(?:capital spending|purchases of land, buildings,? and equipment)$", re.I)
NAMED_WORKING_TAG = re.compile(
    r"IncreaseDecreaseIn(?:AccountsReceivable(?:Trade)?|TradeAndOtherReceivables|Receivables|Inventories|Inventory|"
    r"PrepaidExpenses?|AccountsPayable(?:Trade|AndAccruedLiabilities)?|TradeAccountsPayable|"
    r"AccruedExpenses|AccruedCompensation|DeferredRevenue(?:Current|AndContractLiabilities)?|"
    r"ContractWithCustomer(?:Asset|Liability)|BillingInExcessOfCostOfEarnings)$")
NONCASH_HEADING = re.compile(r"non[- ]?cash (?:items|adjustments)(?:\s*[-:])?$", re.I)


def usd(value):
    amount = Decimal(str(value)) * DOLLARS_PER_MILLION
    if amount != int(amount):
        raise ValueError("Frozen cash inputs do not resolve to integer dollars")
    return int(amount)


def label(row):
    name = STATEMENTS["row_label"](row).replace("–", "-").replace("−", "-")
    return name.strip(" :")


def numeric_rows(table, left, right, scale, first, last):
    rows = []
    for ordinal in range(first, last):
        row = table[ordinal]
        if row and (value := STATEMENTS["original_value"](row, left, right, aligned=True)) is not None:
            shown, col, printed = value
            amount = shown * scale
            if amount != int(amount):
                return []
            rows.append({"row": ordinal + 1, "column": col + 1, "label": label(row),
                         "amountUsd": int(amount), "printed": printed})
    return rows


def tagged_lines(period):
    if period.get("status") != "statement-identified":
        return {}
    return {(line["label"].lower(), line["amount"]): line for line in period["values"]}


def in_scope(label, enclosed):
    normalized = CHANGE.sub("", label).strip()
    if ASSET.fullmatch(normalized) and (enclosed or normalized != label):
        return "operating-current-asset"
    if LIABILITY.fullmatch(normalized) and (enclosed or normalized != label):
        return "operating-current-liability"
    return None


def operating_roles(table, rows, beginning, old):
    evidence, in_working, in_noncash = [], False, False
    by_row = {row["row"]: row for row in rows}
    for index in range(beginning, rows[-1]["row"] - 1):
        row = table[index]
        if not row:
            continue
        text = label(row)
        value = by_row.get(index + 1)
        if value is None:
            if WORKING_HEADING.fullmatch(text):
                in_working = True
                in_noncash = False
            elif NONCASH_HEADING.fullmatch(text):
                in_noncash = True
            continue
        if index == beginning:
            role = "filed-starting-profit"
        elif not value["amountUsd"]:
            role = "filed-zero"
        elif WORKING_HEADING.fullmatch(text) or WORKING_AGGREGATE.fullmatch(text):
            role = "unsplit-working-capital-aggregate"
        elif TAX_AND_FINANCING.search(text):
            role = "separate-tax-financing-or-long-term-line"
        elif (NONCASH.match(text) or in_noncash) and not in_working:
            role = "noncash-profit-adjustment"
        else:
            role = in_scope(text, in_working)
            matched = old.get((text.lower(), value["amountUsd"]))
            if role is None and matched and matched["taxonomy"].startswith("us-gaap/") and NAMED_WORKING_TAG.fullmatch(matched["tag"]):
                role = in_scope(text, True)
            if role is None and matched and matched["tag"].startswith(("Depreciation", "Amortization", "ShareBased",
                                                                      "OtherNoncash", "DeferredIncomeTax")):
                role = "confirmed-noncash-adjustment-tag"
            if role is None:
                role = "unclassified-operating-row"
        evidence.append({**value, "role": role})
    return evidence


def note_components(tables, annual, subtotal):
    candidates = []
    for table_no, table in enumerate(tables, 1):
        matches = [index for index, row in enumerate(table) if row and WORKING_HEADING.fullmatch(label(row))
                   and not any(STATEMENTS["TABLES"]["number"](row[1:], i) is not None for i in range(len(row) - 1))]
        if not matches:
            continue
        for heading in matches:
            stop = next((i for i in range(heading + 1, min(len(table), heading + 18)) if len(table[i]) > 1 and
                         (WORKING_HEADING.fullmatch(label(table[i])) or re.fullmatch(
                             r"total(?: working capital)?|net cash flows?|working capital|"
                             r"(?:net )?cash (?:from|provided by \(used in\)|used in).{0,90}", label(table[i]), re.I))), None)
            if stop is None:
                continue
            first_component = next((i for i in range(heading + 1, stop) if len(table[i]) > 1
                                    and not STATEMENTS["YEAR"].fullmatch(label(table[i]))
                                    and any(STATEMENTS["TABLES"]["number"](table[i][1:], j) is not None
                                            for j in range(len(table[i]) - 1))), stop)
            first_profit = next((i for i, row in enumerate(table[:heading]) if len(row) > 1 and NET_INCOME.fullmatch(label(row))), None)
            header_end = first_profit if first_profit is not None else first_component
            for left, right, shown_scale in STATEMENTS["dated_columns"](table, header_end, annual["periodEnd"]):
                for scale in ([shown_scale] if shown_scale else (1_000, 1_000_000)):
                    rows = numeric_rows(table, left, right, scale, first_component, stop + 1)
                    if len(rows) < 3 or rows[-1]["row"] != stop + 1 or rows[-1]["amountUsd"] != subtotal:
                        continue
                    if sum(row["amountUsd"] for row in rows[:-1]) != subtotal:
                        continue
                    parts, assets, liabilities = [], 0, 0
                    for row in rows[:-1]:
                        text = row["label"]
                        role = ("separate-tax-financing-or-long-term-line" if TAX_AND_FINANCING.search(text) else
                                None if UNKNOWN_BASIS.search(text) else in_scope(text, True))
                        assets += role == "operating-current-asset"
                        liabilities += role == "operating-current-liability"
                        parts.append({**row, "role": role or ("filed-zero" if row["amountUsd"] == 0 else "unclassified-note-row")})
                    if assets and liabilities:
                        candidates.append({"table": table_no, "heading": label(table[heading]), "subtotal": rows[-1],
                                           "rows": parts, "printedScale": scale})
    distinct = {tuple((r["label"], r["amountUsd"], r["role"]) for r in c["rows"]) for c in candidates}
    return candidates[0] if len(distinct) == 1 else None


def investing_review(rows, expected_capex, *, recover_layout=False):
    amounts = rows[:-1]
    acquisitions = [row for row in amounts if ACQUISITIONS.fullmatch(row["label"]) or
                    recover_layout and RECOVERED_ACQUISITIONS.fullmatch(row["label"])]
    sales = [row for row in amounts if DISPOSALS.fullmatch(row["label"])]
    ambiguous = [row for row in amounts if ACQUISITION_RELATED.search(row["label"]) and row not in acquisitions and row not in sales]
    capex = [row for row in amounts if (STATEMENTS["CAPEX"].fullmatch(row["label"]) or OTHER_CAPEX.fullmatch(row["label"]))
             and row["amountUsd"] == -expected_capex]
    closes = bool(rows) and sum(row["amountUsd"] for row in amounts) == rows[-1]["amountUsd"]
    cash = -acquisitions[0]["amountUsd"] if closes and len(acquisitions) == 1 and acquisitions[0]["amountUsd"] <= 0 else None
    disposal = sales[0]["amountUsd"] if closes and len(sales) == 1 and sales[0]["amountUsd"] >= 0 else None
    mixed_sales = [row for row in amounts if recover_layout and MIXED_DISPOSAL.fullmatch(row["label"])]
    return {"investingCashSubtotalReconciled": closes, "rows": rows,
            **({"mixedBusinessAndPropertyProceedsUsd": sum(max(0, row["amountUsd"]) for row in mixed_sales)}
               if closes and mixed_sales else {}),
            **({"recoveredAcquisitionCashLabel": acquisitions[0]["label"]}
               if recover_layout and cash is not None and not ACQUISITIONS.fullmatch(acquisitions[0]["label"]) else {}),
            "acquisitionCashPaidUsd": cash, "saleCashProceedsUsd": disposal, "ambiguousAcquisitionLines": ambiguous,
            "ordinaryCapexMatchesFrozen": closes and len(capex) == 1}


def recovered_columns(table, start, period):
    headers = table[:start]
    cells = [text for row in headers for _, _, text in row]
    if any(STATEMENTS["PERIOD_OTHER"].search(text) or STATEMENTS["NONSTATEMENT"].search(text) or
           ((days := DAYS_ENDED.search(text)) and not 330 <= int(days[1]) <= 400) for text in cells):
        return
    for left, right, scale in STATEMENTS["dated_columns"](table, start, period):
        yield left, right, scale, None
    scales = {STATEMENTS["MULTIPLIER"][word] for text in cells if (match := STATEMENTS["SCALE"].search(text))
              for word in STATEMENTS["MULTIPLIER"] if word in match[0].lower()}
    if len(scales) > 1:
        return
    local_dates = []
    for row in headers:
        for left, right, text in row:
            if left == 0:
                continue
            if match := STATEMENTS["TABLES"]["DATE"].search(text):
                if match[3]:
                    ending = f"{match[3]}-{STATEMENTS['TABLES']['MONTHS'][match[1].lower()]:02}-{int(match[2]):02}"
                    local_dates.append((left, right, ending, text))
    # These headers print a separate fiscal date over each numeric column.
    # A spanning caption or a bare fiscal-year number cannot supply the date.
    if len({ending for _, _, ending, _ in local_dates}) >= 2 and len({left for left, _, _, _ in local_dates}) >= 2:
        for left, right, ending, text in local_dates:
            if ending == period and "restated" not in text.lower() and "adjusted" not in text.lower():
                yield left, right, next(iter(scales), None), {"fiscalDateHeader": text}
    # Explicit comparative adjustments keep their original column labels.
    adjusted = [(left, right, text) for row in headers for left, right, text in row
                if (found := ADJUSTED_YEAR.fullmatch(text)) and found[1] == period[:4]]
    cleaned = [[(left, right, m[1] if (m := ADJUSTED_YEAR.fullmatch(text)) else text)
                for left, right, text in row] for row in headers]
    if adjusted:
        for left, right, scale in STATEMENTS["dated_columns"](cleaned, start, period):
            for a, b, text in adjusted:
                if (a, b) == (left, right):
                    yield left, right, scale, {"adjustedComparativeHeader": text}


def remove_printed_adjustment_subtotals(rows, table, beginning):
    components, subtotals = [], []
    for position, row in enumerate(rows):
        if position == 0 or position + 1 == len(rows):
            components.append(row)
            continue
        label_text = row["label"]
        excludes_profit = ADJUSTMENT_SUBTOTAL.fullmatch(label_text)
        includes_profit = ADJUSTED_PROFIT.fullmatch(label_text)
        start = 1 if excludes_profit else 0
        preceding = components[start:]
        if (excludes_profit or includes_profit) and len(preceding) >= 2 and not subtotals and not any(
                table[index] and WORKING_HEADING.fullmatch(label(table[index])) for index in range(beginning, row["row"] - 1)
        ) and sum(item["amountUsd"] for item in preceding) == row["amountUsd"]:
            subtotals.append({**row, "componentRows": [item["row"] for item in preceding]})
        else:
            components.append(row)
    return components, subtotals


def cash_statement(tables, annual, previous, *, recover_layout=False):
    operating_total = usd(annual["operatingCashFlow"])
    analyses = []
    old = tagged_lines(previous)
    for table_no, table in enumerate(tables, 1):
        starts = [i for i, row in enumerate(table) if len(row) > 1 and (NET_INCOME.fullmatch(label(row)) or
                  recover_layout and RECOVERED_NET_INCOME.fullmatch(label(row)))]
        if not starts:
            continue
        totals = {kind: [i for i, row in enumerate(table) if len(row) > 1 and (pattern.fullmatch(label(row)) or
                         recover_layout and RECOVERED_CASH_TOTALS[kind].fullmatch(label(row)))]
                  for kind, pattern in CASH_TOTALS.items()}
        if not all(totals.values()):
            continue
        for start in starts:
            columns = (recovered_columns(table, start, annual["periodEnd"]) if recover_layout else
                       ((left, right, scale, None) for left, right, scale in
                        STATEMENTS["dated_columns"](table, start, annual["periodEnd"])))
            for left, right, shown_scale, header in columns:
                for scale in ([shown_scale] if shown_scale else (1_000, 1_000_000)):
                    for end in totals["operating"]:
                        if start >= end or end - start > 60:
                            continue
                        bridge = numeric_rows(table, left, right, scale, start, end + 1)
                        if (len(bridge) < 5 or bridge[0]["row"] != start + 1 or bridge[-1]["row"] != end + 1
                                or bridge[-1]["amountUsd"] != operating_total):
                            continue
                        subtotals = []
                        if recover_layout and sum(row["amountUsd"] for row in bridge[:-1]) != operating_total:
                            bridge, subtotals = remove_printed_adjustment_subtotals(bridge, table, start)
                        if sum(row["amountUsd"] for row in bridge[:-1]) != operating_total:
                            continue
                        investing_end = next((i for i in totals["investing"] if i > end), None)
                        financing_end = next((i for i in totals["financing"] if i > end), None)
                        if (investing_end is None or financing_end is None or
                                not recover_layout and not any(i > investing_end for i in totals["financing"])):
                            continue
                        if recover_layout and (len(totals["investing"]) != 1 or len(totals["financing"]) != 1):
                            continue
                        if any(row and DISCONTINUED.fullmatch(label(row)) for row in table[start:investing_end]):
                            continue
                        investing_start = (max(end, financing_end) if recover_layout and financing_end < investing_end else end) + 1
                        investing = numeric_rows(table, left, right, scale, investing_start, investing_end + 1)
                        if not investing or investing[-1]["row"] != investing_end + 1:
                            continue
                        reviewed = investing_review(investing, usd(annual["capex"]), recover_layout=recover_layout)
                        if recover_layout and (not reviewed["investingCashSubtotalReconciled"] or
                                               STATEMENTS["original_value"](table[financing_end], left, right, aligned=True) is None):
                            continue
                        roles = operating_roles(table, bridge, start, old)
                        working = [row for row in roles if row["role"] in ("operating-current-asset", "operating-current-liability")]
                        unknown = [row for row in roles if row["role"] == "unclassified-operating-row"]
                        aggregate = [row for row in roles if row["role"] == "unsplit-working-capital-aggregate"]
                        note = note_components(tables, annual, aggregate[0]["amountUsd"]) if len(aggregate) == 1 else None
                        if note and not working:
                            working = [row for row in note["rows"] if row["role"] in ("operating-current-asset", "operating-current-liability")]
                            unknown.extend(row for row in note["rows"] if row["role"] == "unclassified-note-row")
                            aggregate = []
                        complete = {row["role"] for row in working} == {
                            "operating-current-asset", "operating-current-liability"} and not unknown and not aggregate
                        analyses.append({"table": table_no, "printedScale": scale, "cashRows": roles,
                                         "operatingCashSubtotal": bridge[-1], "workingCapitalNote": note,
                                         "identifiedWorkingCapitalCashEffectUsd": sum(row["amountUsd"] for row in working) if working else None,
                                         "workingCapitalComponentsComplete": complete, "unclassifiedOperatingRows": unknown,
                                         "unresolvedWorkingCapitalSubtotals": aggregate,
                                         **reviewed,
                                         **({"layoutRecovery": {
                                             "operatingSubtotalLabel": label(table[end]),
                                             "investingSubtotalLabel": label(table[investing_end]),
                                             "financingSubtotalLabel": label(table[financing_end]),
                                             "financingBeforeInvesting": financing_end < investing_end,
                                             **({"printedAdjustmentSubtotals": subtotals} if subtotals else {}),
                                             **(header or {})}} if recover_layout else {})})
    signatures = {(
        tuple((row["label"], row["amountUsd"]) for row in item["cashRows"]),
        tuple((row["label"], row["amountUsd"]) for row in item["rows"]),
    ) for item in analyses}
    if len(signatures) == 1:
        best = analyses[0]
        if recover_layout:
            best = next((item for item in analyses if "adjustedComparativeHeader" in item["layoutRecovery"]), best)
        return {"status": "reconciled-original-operating-cash", **best}
    return {"status": "conflicting-original-cash-statements" if signatures else "no-reconciled-original-cash-statement"}


def reconcile_filing(item):
    accession, requested, doc, recover_layout = item
    if "html" not in doc:
        return accession, {annual["periodEnd"]: {"status": doc["status"]} for annual, _ in requested}
    raw = STATEMENTS["read_archive"](doc["html"], decode=False)
    if STATEMENTS["DIGEST"](raw) != doc["htmlSha256"]:
        raise ValueError(f"Operating annual HTML digest failed replay: {accession}")
    tables = STATEMENTS["ALIGNED"]["aligned_tables"](type("Parser", (), STATEMENTS["TABLES"]), raw)
    return accession, {annual["periodEnd"]: cash_statement(tables, annual, previous, recover_layout=recover_layout)
                       for annual, previous in requested}


def inputs():
    receipts, hashes, cohorts = {}, {}, {}
    for name in (INPUT, ORIGINALS, FLATTENED, SCOPE):
        item, hashes[name] = STATEMENTS["load_receipt"](name)
        receipts[name] = item
        if "detail" in item:
            cohorts[name] = STATEMENTS["read_archive"](item["detail"])
    if (receipts[FLATTENED]["inputReceiptSha256"] != hashes[INPUT]
            or receipts[SCOPE]["inputReceiptSha256"] != hashes[INPUT]
            or receipts[SCOPE]["statementReceiptSha256"] != hashes[FLATTENED]
            or receipts[ORIGINALS]["formationInputsSha256"] != hashes[INPUT]):
        raise ValueError("The original cash review uses inconsistent frozen inputs")
    return cohorts, STATEMENTS["read_archive"](receipts[ORIGINALS]["documents"]), hashes


def replay(workers, recover_layout=False):
    cohorts, documents, hashes = inputs()
    requested, slots = defaultdict(dict), []
    for book, flattened, scope in zip(*(cohorts[key] for key in (INPUT, FLATTENED, SCOPE))):
        formation = book["summary"]["decisionAt"]
        if formation[:10] != flattened["formation"] or formation[:10] != scope["formation"]:
            raise ValueError("The historical cash cohorts do not align")
        legacy = {row["issuerId"]: row for row in flattened["histories"]}
        events = {row["issuerId"]: row for row in scope["cases"]}
        for row in book["rows"]:
            if not row["coherent"]:
                continue
            cik = row["issuerId"]
            previous = legacy[cik]
            history_slots = []
            for annual, period in zip(row["reviews"], previous["periods"]):
                access, end = annual["accession"], annual["periodEnd"]
                doc = documents[access]
                if (access != period["accession"] or end != period["periodEnd"] or doc["cik"] != cik
                        or ("catalogAcceptedAt" in doc and ARCHIVE["time"](doc["catalogAcceptedAt"]) >= ARCHIVE["time"](formation))):
                    raise ValueError(f"Cash filing does not match the frozen issuer, period or decision time: {access}")
                request = ({key: annual[key] for key in ("periodEnd", "capex", "operatingCashFlow")},
                           {key: period[key] for key in ("status", "values") if key in period})
                if requested[access].setdefault(end, request) != request:
                    raise ValueError(f"Frozen operating-cash context varies: {access} {end}")
                history_slots.append((access, end))
            if len(history_slots) != 3:
                raise ValueError("The frozen operating study requires three fiscal reports per history")
            slots.append((formation, row, previous, events[cik], history_slots))

    baseline_sha = None
    statements = {}
    if recover_layout:
        prior, baseline_sha = STATEMENTS["load_receipt"]("operating-cash-components-receipt")
        if prior["dependencySha256"] != hashes:
            raise ValueError("The expanded layout pass requires the original source basis")
        statements = STATEMENTS["read_archive"](prior["detail"])["statements"]
        if {key: set(rows) for key, rows in statements.items()} != {key: set(rows) for key, rows in requested.items()}:
            raise ValueError("The original cash cases differ from the registered source population")
        for access, periods in statements.items():
            for end, result in periods.items():
                if result.get("investingCashSubtotalReconciled"):
                    annual = requested[access][end][0]
                    revised = investing_review(result["rows"], usd(annual["capex"]), recover_layout=True)
                    if revised.get("recoveredAcquisitionCashLabel") or revised.get("mixedBusinessAndPropertyProceedsUsd") is not None:
                        result.update(revised)
    missing = ((key, [value for day, value in periods.items() if
                      statements.get(key, {}).get(day, {}).get("status") != "reconciled-original-operating-cash"])
               for key, periods in sorted(requested.items()))
    payload = ((key, periods, documents[key], recover_layout) for key, periods in missing if periods)
    with ProcessPoolExecutor(max_workers=workers) as pool:
        for accession, results in pool.map(reconcile_filing, payload, chunksize=4):
            retained = statements.setdefault(accession, {})
            for period, result in results.items():
                if period not in retained or result.get("layoutRecovery"):
                    retained[period] = result
    output, counts = defaultdict(list), defaultdict(Counter)
    comparisons = {}
    for formation, row, previous, scope, periods in slots:
        review = [statements[access][end] for access, end in periods]
        closed = all(result["status"] == "reconciled-original-operating-cash" for result in review)
        working = all(result.get("workingCapitalComponentsComplete", False) for result in review)
        investing = all(result.get("investingCashSubtotalReconciled", False) for result in review)
        acq = all(result.get("acquisitionCashPaidUsd") is not None and not result["ambiguousAcquisitionLines"] for result in review)
        material = []
        for annual, frozen_period, result, key in zip(row["reviews"], previous["periods"], review, periods):
            reported = result.get("acquisitionCashPaidUsd")
            prior = frozen_period.get("cashAcquisitions")
            if reported is not None and not result["ambiguousAcquisitionLines"]:
                amounts = {"originalAcquisitionCashUsd": reported,
                           "flattenedAcquisitionCashUsd": usd(prior) if prior is not None else None}
                if comparisons.setdefault(key, amounts) != amounts:
                    raise ValueError(f"Acquisition outlay comparison differs across repeated histories: {key}")
            sales = usd(annual["revenue"])
            disposition_ceiling = (result.get("saleCashProceedsUsd") or 0) + result.get("mixedBusinessAndPropertyProceedsUsd", 0)
            if sales > 0 and max(reported or 0, disposition_ceiling) >= sales * Decimal("0.05"):
                material.append(annual["periodEnd"])
        scope_flag = bool(scope["scopeReview"] or scope["reportingReview"] or material or
                          any("adjustedComparativeHeader" in result.get("layoutRecovery", {}) for result in review))
        support = working and investing and acq and not scope_flag and scope["catalogSegmentsAvailable"] and row["depreciation"] and all(
            result.get("ordinaryCapexMatchesFrozen", False) for result in review)
        values = {"originalCashTotalsEveryYear": closed, "splitWorkingCapitalEveryYear": working,
                  "investingSubtotalEveryYear": investing, "filedAcquisitionCashEveryYear": acq,
                  "capitalCashComponentsWithoutKnownScopeFlags": bool(support)}
        counts[formation].update({**values, "coherentHistories": 1, "earlierCashTotalsEveryYear": previous["reconciled"],
                                  "earlierSplitWorkingCapitalEveryYear": previous["completeComponents"]})
        output[formation].append({"cik": row["issuerId"], "periods": periods, "knownScopeOrReportingFlag": scope_flag,
                                  "originalMaterialAcquisitionOrSalePeriods": material, **values})
    status = Counter(entry["status"] for by_period in statements.values() for entry in by_period.values())
    return {"schemaVersion": 1, "mode": "operating-original-annual-cash-components", "dependencySha256": hashes,
            **({"earlierComponentsSha256": baseline_sha, "layoutRecovery": {
                "additionalReconciledAnnualContexts": sum("layoutRecovery" in entry for rows in statements.values() for entry in rows.values()),
                "acquisitionLabelRecoveries": sum("recoveredAcquisitionCashLabel" in entry for rows in statements.values()
                                                   for entry in rows.values()),
                "policy": "Original printed operating and investing subtotals must each close exactly in the same fiscal column. "
                          "Retain financing-before-investing presentation, explicit dates and adjusted comparatives separately. "
                          "A printed intermediate subtotal is counted once after it equals its displayed components. "
                          "Keep restaurant purchase cash separate from mixed business and property sale proceeds."}}
               if recover_layout else {}),
            "policy": "Reconcile the displayed operating cash components to the frozen company total. "
                      "Separately prove the investing subtotal and acquisition outlay. Keep unclassified and mixed-scope "
                      "working capital unresolved. A missing acquisition row provides no proof of zero spending. "
                      "Formation evidence is evaluated before matching future targets.",
            "uniqueOriginalAnnualContexts": sum(len(periods) for periods in statements.values()),
            "periodStatusCounts": dict(sorted(status.items())),
            "acquisitionCashCoverage": {
                "originalAnnualContexts": len(comparisons),
                "explicitZeroContexts": sum(row["originalAcquisitionCashUsd"] == 0 for row in comparisons.values()),
                "originalAmountRecoveredWhereFlattenedMissing": sum(row["flattenedAcquisitionCashUsd"] is None for row in comparisons.values()),
                "originalAndFlattenedDifferences": sum(row["flattenedAcquisitionCashUsd"] not in (None, row["originalAcquisitionCashUsd"])
                                                       for row in comparisons.values()),
            },
            "formations": [{"decisionAt": date, "counts": dict(data)} for date, data in counts.items()],
            "detail": STATEMENTS["archive_json"]({"statements": statements, "formationHistories": output,
                                                  "acquisitionCashComparisons": [
                                                      {"accession": key[0], "periodEnd": key[1], **value}
                                                      for key, value in sorted(comparisons.items())
                                                  ]})}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workers", type=int, choices=(1, 2, 3, 4), default=3)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--recover-layouts", action="store_true")
    args = parser.parse_args()
    result = replay(args.workers, args.recover_layouts)
    with args.output.open("x") as handle:
        json.dump(result, handle, indent=2)
        handle.write("\n")
    print(json.dumps(result["periodStatusCounts"], indent=2))
