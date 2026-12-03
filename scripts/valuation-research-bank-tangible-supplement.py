"""Resolve original bank tangible equity using dated balance sheets and filing notes."""

import argparse
from collections import Counter
from decimal import Decimal
from functools import lru_cache
import json
from pathlib import Path
import re

from importlib.util import module_from_spec, spec_from_file_location


SPEC = spec_from_file_location("prior_recovery", Path(__file__).with_name(
    "valuation-research-bank-tangible-recovery.py"))
PRIOR = module_from_spec(SPEC)
SPEC.loader.exec_module(PRIOR)
BANK, SOURCE, TABLES, TANGIBLE = PRIOR.BANK, PRIOR.SOURCE, PRIOR.TABLES, PRIOR.TANGIBLE
EARLIER = "bank-tangible-recovery-receipt"
CLOSING_SECTIONS = re.compile(r"liabilities(?: and (?:share|stock)holders' equity)?$")
BOOK = re.compile(r"tangible book value$")
AMORTIZATION = re.compile(r"(other intangible assets, net) of accumulated amortization of \$[\d,]+ and \$[\d,]+ at .+, respectively$")
ACQUIRED_PREMIUM = "premiums on deposits acquired, net"
PREMIUM_NOTE = (
    "Premiums on acquired deposits represent the intangible value of depositor relationships resulting from "
    "deposit liabilities assumed in various acquisitions."
)
OTHER_INCLUDES_SERVICING = re.compile(r"^Other intangible assets include [^.]+ and mortgage servicing rights\.", re.I)
SERVICING_AMOUNT = re.compile(
    r"\bMortgage servicing rights(?:, at an amortized cost basis,)? totaled \$(?P<value>[\d,.]+)"
    r"(?P<millions> million)? at (?P<date>[A-Za-z]+ \d{1,2}, \d{4})", re.I,
)
INTANGIBLE_HEADING = re.compile(r"note \d+\s+[—–-]\s+goodwill and other intangible assets", re.I)
CORE_TABLE = re.compile(
    r"^The following table presents the gross carrying amount of core deposit intangible"
    r"(?: assets)? and accumulated amortization as of", re.I,
)
CORE_BALANCES = re.compile(
    r"(?:Gross balance \(1\)) \$ ([\d,]+) \$ ([\d,]+) "
    r"Accumulated amortization \(1\) \(([\d,]+) ?\) \(([\d,]+) ?\) "
    r"Net carrying balance \(1\) \$ ([\d,]+) \$ ([\d,]+)", re.I,
)
FAIR_VALUE_SERVICING = re.compile(
    r"mortgage servicing rights that are included in Other assets", re.I,
)
MSR_FOOTNOTE_ROW = re.compile(r'Mortgage servicing rights \("MSRs"\)\s*\((\d)\)', re.I)
SERVICING_NOTE = re.compile(
    r"(?:"
    r"\b(?:the )?(?:mortgage |loan )?servicing (?:assets?|rights) (?:totaled|totalled|amounted to) "
    r"[^.;]{0,150}?\b(?:was|were) included in other assets\b"
    r"|\b(?:includes?|records?) (?:a |the )?(?:mortgage |loan )?servicing (?:assets?|rights)"
    r"(?: initially)? at fair value within its other assets category\b"
    r"|\b(?:mortgage |loan )?servicing (?:assets?|rights) (?:are|is|were) "
    r"(?:carried|recorded|included|reported|classified) in (?:the )?(?:accrued (?:interest|income) and )?other assets\b"
    r")", re.I,
)
ROUNDED_OTHER = re.compile(
    r"^Other intangible assets\. As of (?P<date>[A-Za-z]+ \d{1,2}, \d{4}) and [A-Za-z]+ \d{1,2}, \d{4}, "
    r".{0,120}? had \$(?P<value>\d+\.\d+) million and \$\d+\.\d+ million, respectively, "
    r"of other intangible assets included in Other intangibles in the Consolidated Balance Sheets\b", re.I,
)


def row_label(row):
    return TANGIBLE.label(row[0][2]) if row else ""


def numbered_amount(row, position, count):
    values = list(TANGIBLE.figures(TABLES, row))
    return values[position] if len(values) == count else None


def stated_date(label, period):
    return TANGIBLE.dated_column(TABLES, [[(0, 1, label)]], 0, period)


def number_text(value):
    return int(value.replace(",", ""))


def component(row, position, count, scale, line, *, deduction=False):
    name = row_label(row)
    if name == "adjustments":
        return None
    amortization = AMORTIZATION.fullmatch(name)
    kind = ("acquired-deposit-premium" if name == ACQUIRED_PREMIUM else
            PRIOR.classify(amortization[1] if amortization else name))
    number = numbered_amount(row, position, count)
    if not kind or number is None:
        return None
    _, value, printed = number
    if value < 0 and not deduction:
        return None
    return {"row": line, "kind": kind, "amount": int(abs(value) * scale), "label": row[0][2], "printed": printed}


def supplemental_balance(rows, period, book, assets):
    labels = [row_label(row) for row in rows]
    asset_line = next((i for i, label in enumerate(labels) if TANGIBLE.ASSETS_TOTAL.fullmatch(label)), None)
    if asset_line is None:
        totals = [i for i, label in enumerate(labels) if label == "total"]
        if len(totals) != 2 or "assets" not in labels[:totals[0]] or not any(
                CLOSING_SECTIONS.fullmatch(label) for label in labels[totals[0] + 1:totals[1]]):
            return
        asset_line, closing_line = totals
    else:
        closing = [i for i, label in enumerate(labels) if i > asset_line and TANGIBLE.ASSETS_CLOSE.fullmatch(label)]
        if len(closing) != 1:
            return
        closing_line = closing[0]
    totals = list(TANGIBLE.figures(TABLES, rows[asset_line]))
    closing = list(TANGIBLE.figures(TABLES, rows[closing_line]))
    if [n[1] for n in totals] != [n[1] for n in closing]:
        return
    normalized = PRIOR.normalized_table(rows)
    count = len(totals)
    for position, (column, total, printed_assets) in enumerate(totals):
        if not TANGIBLE.dated_column(TABLES, normalized[:asset_line], column, period):
            continue
        for scale in sorted(TANGIBLE.scales(TABLES, rows, asset_line)):
            if total * scale != assets:
                continue
            equity = next(({"row": i + 1, "label": rows[i][0][2], "printed": value[2]}
                           for i in range(asset_line + 1, closing_line) if (
                               TANGIBLE.COMMON_EQUITY.fullmatch(labels[i]) or
                               PRIOR.NAMED_COMMON_EQUITY.fullmatch(labels[i]) or labels[i] == "total equity")
                           and (value := numbered_amount(rows[i], position, count)) and value[1] * scale == book), None)
            if equity:
                deductions = [entry for i, row in enumerate(rows[:asset_line]) if
                              (entry := component(row, position, count, scale, i + 1)) and
                              entry["kind"] in {"goodwill", "other", "combined", "servicing", "acquired-deposit-premium"}]
                if deductions:
                    yield {"scale": scale, "amountPosition": position + 1, "assets": assets,
                           "assetTotalRow": asset_line + 1, "liabilitiesAndEquityTotalRow": closing_line + 1,
                           "assetTotalPrinted": printed_assets, "equity": equity, "deductions": deductions}


def filed_bridges(rows, period, book):
    labels = [row_label(row).removesuffix(" (gaap)").removeprefix("non-gaap ") for row in rows]
    opening = None
    normalized = PRIOR.normalized_table(rows)
    for i, label in enumerate(labels):
        if TANGIBLE.COMMON_EQUITY.fullmatch(label):
            opening = i
        if opening is None or not 1 < i - opening <= 14 or not (TANGIBLE.TANGIBLE.fullmatch(label) or BOOK.fullmatch(label)):
            continue
        equity = list(TANGIBLE.figures(TABLES, rows[opening]))
        for position, (column, gross, _) in enumerate(equity):
            if not TANGIBLE.dated_column(TABLES, normalized[:opening], column, period):
                # Some year-end headers place the December 31 cell over all columns but shift the year row.
                headings = [text for row in normalized[:opening] for _, _, text in row]
                years = [text for text in headings if re.fullmatch(r"(?:19|20)\d{2}", text)]
                if (not period.endswith("-12-31") or len(years) != len(equity) or len(set(years)) != len(years)
                        or "December 31," not in headings or years[position] != period[:4]):
                    continue
            final = numbered_amount(rows[i], position, len(equity))
            if final is None or final[1] <= 0:
                continue
            for scale in sorted(TANGIBLE.scales(TABLES, rows, opening)):
                deductions = [component(rows[j], position, len(equity), scale, j + 1, deduction=True)
                              for j in range(opening + 1, i) if labels[j] not in ("", "adjustments", "less")]
                if not deductions or any(entry is None for entry in deductions):
                    continue
                changes = sum(entry["amount"] for entry in deductions)
                preferred_minority = sum(entry["amount"] for entry in deductions if entry["kind"] in ("preferred", "minority"))
                if gross * scale - preferred_minority == book and gross * scale - changes == final[1] * scale:
                    yield {"row": i + 1, "label": rows[i][0][2], "reportedTangibleCommonEquity": int(final[1] * scale),
                           "deductions": deductions}


def normalize_rounding(blocks, applicable_facts, deductions, period):
    exact = next((entry["amount"] for entry in deductions if entry["kind"] == "other"), None)
    tag = BANK.TAGS["other"]
    existing = applicable_facts.get(tag, [])
    if exact is None or len(existing) != 1 or existing == [exact]:
        return None
    for block in blocks:
        note = ROUNDED_OTHER.match(block)
        if not note or not stated_date(note["date"], period):
            continue
        printed = Decimal(note["value"])
        units = Decimal(1_000_000)
        precision = units.scaleb(printed.as_tuple().exponent)
        rounded = int(printed * units)
        if rounded == existing[0] and abs(rounded - exact) < precision / 2:
            applicable_facts[tag] = [exact]
            return {"tag": tag, "taggedAmount": rounded, "balanceSheetAmount": exact,
                    "notePrecisionUsd": int(precision), "filedNote": note[0]}
    return None


def filed_servicing_amount(blocks, period):
    matches = []
    for block in blocks:
        note = SERVICING_AMOUNT.search(block)
        if not note or not stated_date(note["date"], period):
            continue
        printed = Decimal(note["value"].replace(",", ""))
        multiplier = Decimal(1_000_000 if note["millions"] else 1)
        matches.append({"disclosedAmount": int(printed * multiplier),
                        "precisionUsd": int(multiplier.scaleb(printed.as_tuple().exponent)),
                        "filedNote": note[0]})
    values = {(item["disclosedAmount"], item["precisionUsd"]) for item in matches}
    return matches[0] if len(values) == 1 else None


def servicing_in_other(book, deductions, bridges, blocks, period):
    note = filed_servicing_amount(blocks, period)
    if note is None:
        return None
    gross = sum(row["amount"] for row in deductions if row["kind"] in ("goodwill", "other"))
    inclusion = next((matched[0] for block in blocks if (matched := OTHER_INCLUDES_SERVICING.match(block))), None)
    linked = [(bridge, bridge["reportedTangibleCommonEquity"] - (book - gross)) for bridge in bridges
              if len(bridge["deductions"]) == 1 and bridge["deductions"][0]["kind"] == "combined"]
    if not linked and inclusion and note["precisionUsd"] == 1:
        linked = [(None, note["disclosedAmount"])]
    other = next(row["amount"] for row in deductions if row["kind"] == "other")
    valid = [(bridge, amount) for bridge, amount in linked if
             0 < amount <= other and 2 * abs(amount - note["disclosedAmount"]) < note["precisionUsd"]]
    if len({amount for _, amount in valid}) == 1:
        bridge, amount = valid[0]
        return {**note, "retainedServicing": amount, "issuerBridgeTable": bridge["table"] if bridge else None,
                "filedInclusion": inclusion}
    return None


def filed_core_deposits_and_servicing(blocks, period):
    """Parse the acquisition-intangible note and the independent servicing carrying-value disclosure."""
    notes = []
    for i, block in enumerate(blocks):
        if block != "Core Deposit Intangibles" or not any(
                INTANGIBLE_HEADING.fullmatch(heading) for heading in blocks[max(0, i - 120):i]):
            continue
        for j in range(i + 1, min(i + 5, len(blocks))):
            if len(blocks) <= j + 3 or not CORE_TABLE.match(blocks[j]) or blocks[j + 1:j + 2] != ["($ in thousands)"]:
                continue
            first_date = blocks[j + 2]
            if first_date == "December 31,":
                first_date += " " + blocks[j + 3]
            if not stated_date(first_date, period):
                continue
            exact = CORE_BALANCES.search(" ".join(blocks[j + 3:j + 27]))
            if exact:
                gross, comparison_gross, amort, comparison_amort, net, comparison_net = map(number_text, exact.groups())
                if gross - amort == net > 0 and comparison_gross - comparison_amort == comparison_net:
                    notes.append({"netCoreDepositIntangibles": net * 1_000, "grossCoreDepositIntangibles": gross * 1_000,
                                  "accumulatedAmortization": amort * 1_000,
                                  "coreDepositNoteCaption": blocks[j], "coreDepositNoteTable": exact[0]})
    if len(notes) != 1:
        return None
    service = []
    for i, block in enumerate(blocks):
        if not FAIR_VALUE_SERVICING.search(block):
            continue
        current = blocks[i + 1:i + 110]
        if current and current[0].isdigit():
            current = current[1:]
        if len(current) < 4 or current[0] != "($ in thousands)" or not stated_date(current[1], period):
            continue
        if current[2:4] != ["Carrying", "Amount"] and current[2:3] != ["Carrying Amount"]:
            continue
        j = next((j for j, label in enumerate(current) if label == "Mortgage servicing rights"), None)
        if j is not None and len(current) > j + 2 and current[j + 1] == "$" and re.fullmatch(r"[\d,]+", current[j + 2]):
            service.append({"carryingValueOfServicingInOtherAssets": number_text(current[j + 2]) * 1_000,
                            "servicingNoteDate": current[1], "servicingPlacement": FAIR_VALUE_SERVICING.search(block)[0]})
    return {**notes[0], **service[0]} if len(service) == 1 else None


def filed_servicing_footnote(tables, blocks, period, facts):
    tagged = {value for tag in BANK.SERVICING_TAGS for value in facts.get(tag, []) if value > 0}
    if len(tagged) != 1:
        return None
    expected = next(iter(tagged))
    for rows in tables:
        for i, row in enumerate(rows):
            if not row or not (marker := MSR_FOOTNOTE_ROW.fullmatch(row[0][2])):
                continue
            dates = PRIOR.normalized_table(rows[:i])
            if not any(amount * 1_000 == expected and TANGIBLE.dated_column(TABLES, dates, column, period)
                       for column, amount, _ in TANGIBLE.figures(TABLES, row)):
                continue
            footnote = re.compile(rf"\({marker[1]}\)\s*Included in other assets in the Consolidated Statements of Financial Condition\.", re.I)
            for block_index, block in enumerate(blocks):
                if block != row[0][2]:
                    continue
                note = footnote.search(" ".join(blocks[block_index + 1:block_index + 75]))
                if note:
                    return f"{block} {note[0]}"
    return None


def reconcile_original(raw, period, book, shares, facts):
    assets = facts.get("Assets", [])
    if len(assets) != 1:
        return {"status": "unresolved", "reasons": ["original-unique-assets-unavailable"]}
    blocks = SOURCE.NOTES.visible_blocks(raw)
    service = next((match[0] for block in blocks if
                    (match := SERVICING_NOTE.search(block) or PRIOR.SERVICING_PLACEMENT.search(block))), None)
    balance, bridges = [], []
    tables = TABLES.FilingTables(raw).tables
    for table, rows in enumerate(tables, 1):
        balance.extend({"table": table, **entry} for entry in supplemental_balance(rows, period, book, assets[0]))
        bridges.extend({"table": table, **entry} for entry in filed_bridges(rows, period, book))
    candidates, failures = [], set()
    if not service and balance:
        service = filed_servicing_footnote(tables, blocks, period, facts)
    acquisition_note = filed_core_deposits_and_servicing(blocks, period) if balance else None
    for source in balance:
        deductions = source["deductions"]
        scope = Counter(x["kind"] for x in deductions if x["kind"] != "servicing")
        qualified_bridges, service_adjustment, premium_note = [], None, None
        if scope == {"goodwill": 1}:
            goodwill = next(entry for entry in deductions if entry["kind"] == "goodwill")
            qualified_bridges = [bridge for bridge in bridges if
                                 [entry["amount"] for entry in bridge["deductions"] if entry["kind"] == "goodwill"]
                                 == [goodwill["amount"]]
                                 and all(entry["kind"] in ("goodwill", "servicing", "preferred", "minority") or
                                         (entry["kind"] == "other" and entry["amount"] == 0)
                                         for entry in bridge["deductions"])]
            if not qualified_bridges and not acquisition_note:
                failures.add("sole-goodwill-line-needs-issuer-reconciliation")
                continue
            if acquisition_note:
                deductions = [*deductions, {"kind": "other", "amount": acquisition_note["netCoreDepositIntangibles"]}]
        elif scope == {"goodwill": 1, "acquired-deposit-premium": 1}:
            premium_note = next((block for block in blocks if block.startswith(PREMIUM_NOTE)), None)
            if premium_note is None:
                failures.add("acquired-deposit-premium-needs-deduction-scope-note")
                continue
            deductions = [{**entry, "kind": "other"} if entry["kind"] == "acquired-deposit-premium" else entry
                          for entry in deductions]
        elif scope == {"goodwill": 1, "other": 1}:
            service_adjustment = servicing_in_other(book, deductions, bridges, blocks, period)
        elif scope != {"combined": 1}:
            failures.add("no-complete-balance-sheet-intangible-scope")
            continue
        normalized = dict(facts)
        rounding = normalize_rounding(blocks, normalized, deductions, period)
        # A same-date bridge deducting servicing on its own line establishes exactly what is retained on the common basis.
        separately_deducted = {entry["amount"] for bridge in qualified_bridges for entry in bridge["deductions"]
                               if entry["kind"] == "servicing"}
        issuer_service = sorted(separately_deducted)
        if service_adjustment:
            servicing = service_adjustment["retainedServicing"]
            deductions = [{**entry, "amount": entry["amount"] - servicing} if entry["kind"] == "other" else entry
                          for entry in deductions]
            separately_deducted.add(servicing)
        if acquisition_note and scope == {"goodwill": 1}:
            separately_deducted.add(acquisition_note["carryingValueOfServicingInOtherAssets"])
        canonical = BANK.canonical({"deductions": deductions}, book, normalized, service, separately_deducted)
        if canonical["status"] != "reconciled":
            failures.add(canonical["status"])
            continue
        if "servicing-presented-separately-on-balance-sheet" in canonical["scope"]:
            canonical["scope"].remove("servicing-presented-separately-on-balance-sheet")
            if service_adjustment:
                canonical["scope"].append("filed-servicing-carrying-value-retained-within-other-intangibles")
            elif acquisition_note and scope == {"goodwill": 1}:
                canonical["scope"].append("filed-servicing-carrying-value-retained-in-other-assets")
            else:
                canonical["scope"].append("issuer-separately-deducts-servicing-on-tangible-book-bridge")
        tce = canonical["tangibleCommonEquity"]
        separate_issuer_deductions = {bridge["reportedTangibleCommonEquity"] + sum(
            item["amount"] for item in bridge["deductions"] if item["kind"] == "servicing") for bridge in bridges}
        if acquisition_note and scope == {"goodwill": 1}:
            separately_disclosed = acquisition_note["carryingValueOfServicingInOtherAssets"]
            separate_issuer_deductions = {value + separately_disclosed if value == tce - separately_disclosed else value
                                          for value in separate_issuer_deductions}
        if any(abs(value - tce) > source["scale"] for value in separate_issuer_deductions):
            failures.add("issuer-bridge-differs-without-reconciled-servicing-scope")
            continue
        candidates.append({**canonical, "commonBook": book, "fiscalShares": shares,
                           "tangibleBookPerFiscalShare": tce / shares, "balanceSheet": source,
                           "issuerTangibleReconciliations": bridges, "filedServicingPlacement": service,
                           "servicingDeductedSeparatelyByIssuer": issuer_service,
                           "servicingIncludedInOtherIntangibles": service_adjustment,
                           "acquiredDepositPremiumNote": premium_note,
                           "acquisitionIntangiblesAndServicingNote": acquisition_note if scope == {"goodwill": 1} else None,
                           "tagRounding": rounding,
                           "issuerReconciliationsProvingGoodwillScope": [entry["table"] for entry in qualified_bridges]})
    values = {entry["tangibleCommonEquity"] for entry in candidates}
    if len(values) == 1:
        return candidates[0]
    if values:
        failures.add("multiple-tangible-totals-from-original")
    return {"status": "unresolved", "reasons": sorted(failures) or ["no-matching-dated-filing-proof"],
            "balanceSheetCandidates": balance, "issuerTangibleReconciliations": bridges}


def replay(replacement):
    dependencies = {}

    def receipt(name):
        value, dependencies[name] = SOURCE.receipt(name)
        return value

    previous, original, shares = (receipt(name) for name in (EARLIER, PRIOR.TANGIBLE_RECEIPT, PRIOR.SHARE_RECEIPT))
    for name in (PRIOR.TANGIBLE_RECEIPT, PRIOR.SHARE_RECEIPT):
        if previous["dependencySha256"][name] != dependencies[name]:
            raise ValueError(f"Previous tangible-equity evidence differs for {name}")
    docs = json.loads(SOURCE.archived(original["documents"]))
    original_rows = {(group["decisionAt"], row["cik"], row["key"]): row
                     for group in json.loads(SOURCE.archived(original["detail"])) for row in group["cases"]}
    share_rows = {(group["decisionAt"], *SOURCE.key(row["formation"])): row
                  for group in json.loads(SOURCE.archived(shares["detail"])) for row in group["cases"]}
    used_replacements = set()

    @lru_cache(maxsize=4)
    def recover(accession, period, book, shares, tagged_json):
        source = docs[accession]
        raw = SOURCE.archived(source["compressedSha256"])
        if SOURCE.digest(raw) != source["originalSha256"]:
            raise ValueError(f"Original filing checksum differs for {accession}")
        if accession in replacement:
            restored = replacement[accession]
            if raw or any(source[key] != restored[key] for key in ("source", "cik", "period")):
                raise ValueError(f"Replacement is only valid for the same originally empty filing at {accession}")
            raw = SOURCE.archived(restored["compressedSha256"])
            if not raw or SOURCE.digest(raw) != restored["originalSha256"]:
                raise ValueError(f"Restored filing checksum differs for {accession}")
            used_replacements.add(accession)
            source = restored
        result = reconcile_original(raw, period, book, shares, json.loads(tagged_json))
        return {**result, "originalSha256": source["originalSha256"], "compressedSha256": source["compressedSha256"]}

    details, counts = [], []
    previous_details = json.loads(SOURCE.archived(previous["detail"]))
    if len(previous_details) != len(previous["formations"]):
        raise ValueError("Earlier tangible-equity cohort count changed")
    for cohort, group in zip(previous_details, previous["formations"]):
        decision = cohort["decisionAt"]
        if group["decisionAt"] != decision:
            raise ValueError("Earlier tangible-equity cohort order changed")
        cases = []
        for row in cohort["cases"]:
            if row["additionalMatchedHistory"]:
                continue
            identity = decision, row["cik"], row["key"]
            frozen, pair = original_rows[identity], share_rows[identity]
            if not frozen["bothBankLinksAndEarnings"] or not SOURCE.pair_has_capital(pair):
                raise ValueError(f"Out-of-scope bank measure for {identity}")
            endpoints = {}
            for side in ("formation", "target"):
                prior, base = row[side], frozen[side]
                if prior["status"] == "reconciled":
                    endpoints[side] = {**prior, "fromEarlierTangibleReceipt": True}
                    continue
                filing = prior["filing"]
                if (filing != base["filing"] or not SOURCE.safe_source(row["cik"], filing) or
                        not SOURCE.eligible(filing, decision, side)):
                    raise ValueError(f"Registered source changed for {identity}")
                source = docs[filing["accession"]]
                if (source["cik"], source["period"], source["source"]) != (
                        row["cik"], filing["periodEnd"], filing["source"]):
                    raise ValueError(f"Registered source provenance changed for {identity}")
                measurements = pair[side]
                result = recover(filing["accession"], filing["periodEnd"], measurements["book"], measurements["shares"],
                                 json.dumps(base["instantTaggedDollars"], sort_keys=True))
                endpoints[side] = {**result, "filing": filing, "previousReasons": prior.get("reasons", []),
                                   "recoveredEndpoint": result["status"] == "reconciled"}
            cases.append({**{key: row[key] for key in ("cik", "key", "ticker", "externalBankCombination")}, **endpoints,
                          "additionalMatchedHistory": all(endpoint["status"] == "reconciled" for endpoint in endpoints.values())})
        windows = {key: cohort[key] for key in ("decisionAt", "formationPeriod", "targetPeriod")}
        additional = sum(row["additionalMatchedHistory"] for row in cases)
        counts.append({**windows, "screenedHistories": len(cases), "previouslyReconciled": group["totalMatchedHistories"],
                       "recoveredEndpoints": sum(row[side].get("recoveredEndpoint", False)
                                                 for row in cases for side in ("formation", "target")),
                       "additionalMatchedHistories": additional,
                       "additionalWithExternalBankCombination": sum(
                           row["externalBankCombination"] and row["additionalMatchedHistory"] for row in cases),
                       "totalMatchedHistories": group["totalMatchedHistories"] + additional})
        details.append({**windows, "cases": cases})
    if used_replacements != set(replacement):
        raise ValueError("Unreferenced replacement filing")
    return {"schemaVersion": 1, "mode": "supplemental-original-bank-tangible-equity-recovery",
            "dependencySha256": dependencies, "restoredOriginals": replacement, "formations": counts,
            "additionalMatchedHistories": sum(row["additionalMatchedHistories"] for row in counts),
            "additionalWithExternalBankCombination": sum(row["additionalWithExternalBankCombination"] for row in counts),
            "recoveredEndpoints": sum(row["recoveredEndpoints"] for row in counts),
            "detail": SOURCE.store(details)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sources", type=Path,
                        default=Path("research/valuation/bank-tangible-supplement-receipt.json"))
    parser.add_argument("--output", type=Path,
                        default=Path("research/valuation/bank-tangible-supplement-receipt.json"))
    args = parser.parse_args()
    report = replay(json.loads(args.sources.read_bytes())["restoredOriginals"])
    args.output.write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps({key: report[key] for key in ("additionalMatchedHistories", "recoveredEndpoints", "formations")}, indent=2))
