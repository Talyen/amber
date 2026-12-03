"""Recover additional dated bank tangible equity from original consolidated statements."""

import argparse
from collections import Counter
from datetime import date
from functools import lru_cache
import importlib.util
import json
from pathlib import Path
import re


SPEC = importlib.util.spec_from_file_location("bank_tangible", Path(__file__).with_name(
    "valuation-research-bank-tangible.py"))
BANK = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(BANK)
SOURCE, TABLES, TANGIBLE = BANK.SOURCE, BANK.SOURCE.TABLES, BANK.TANGIBLE
TANGIBLE_RECEIPT = "bank-tangible-receipt"
SHARE_RECEIPT = "bank-share-bridge-receipt"
SCOPE_RECEIPT = "bank-outcome-scope-receipt"
UNRESOLVED = {"no-closed-dated-intangible-reconciliation", "deduction-scope-unresolved"}
MONTH = re.compile(r"\b(Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\.? (?=\d{1,2}\b)", re.I)
YEAR_STATUS = re.compile(r"((?:19|20)\d{2})\s+\((?:un)?audited\)", re.I)
NUMERIC_DATE = re.compile(r"(\d{1,2})/(\d{1,2})/((?:19|20)\d{2})")
NAMED_COMMON_EQUITY = re.compile(
    r"total (?:fb financial corporation (?:common )?|tompkins financial corporation )shareholders' equity")
BROAD = re.compile(r"core deposits? and other intangibles?(?: assets)?(?:,? net)?")
CORE_DEPOSIT = re.compile(r"core deposits? intangible(?: assets?)?(?:,? net)?")
GOODWILL_AND_DEPOSITS = re.compile(r"goodwill and core deposits? intangible(?: assets?)?(?:,? net)?")
SERVICING = re.compile(r"(?:(?:mortgage|loan) )?servicing (?:rights|assets)(?:, at fair value|, net)?")
SERVICING_PLACEMENT = re.compile(
    r"\b(?:(?:mortgage|loan) servicing (?:rights|assets)|MSRs)\s+(?:that\s+)?"
    r"(?:are recorded at fair value and )?"
    r"(?:is |are |were )?(?:included|recorded|presented|reported) in (?:the )?other assets\b", re.I,
)


def normalize_date_label(text):
    numeric = NUMERIC_DATE.fullmatch(text)
    if numeric:
        month, day, year = map(int, numeric.groups())
        instant = date(year, month, day)
        return f"{instant:%B} {day}, {year}"
    expanded = MONTH.sub(lambda m: next(
        name.capitalize() for name in TABLES.MONTHS if name.startswith(m[1].lower())) + " ", text)
    return YEAR_STATUS.sub(r"\1", expanded)


def classify(text):
    label = TANGIBLE.label(text)
    if BROAD.fullmatch(label):
        return "other"
    if CORE_DEPOSIT.fullmatch(label):
        return "core-deposit-intangible"
    if GOODWILL_AND_DEPOSITS.fullmatch(label):
        return "goodwill-and-core-deposit-intangible"
    if SERVICING.fullmatch(label):
        return "servicing"
    return TANGIBLE.asset_kind(text)


def normalized_table(table):
    return [[(left, right, normalize_date_label(text)) for left, right, text in row] for row in table]


def amount_row(row, column, scale, row_number, kind):
    value = TANGIBLE.anchored_amount(TABLES, row, column)
    if value is None or value[1] < 0:
        return None
    return {"row": row_number, "kind": kind, "amount": int(value[1] * scale),
            "printed": value[2], "label": row[0][2]}


def equity_proof(rows, column, scale, common_book):
    for row in rows:
        if not row:
            continue
        label = TANGIBLE.label(row[0][2])
        if TANGIBLE.COMMON_EQUITY.fullmatch(label) or NAMED_COMMON_EQUITY.fullmatch(label) or label == "total equity":
            figure = TANGIBLE.anchored_amount(TABLES, row, column)
            if figure is not None and figure[1] * scale == common_book:
                return {"label": row[0][2], "printed": figure[2]}
    return None


def balance_proofs(table, raw_rows, period, common_book, assets, annual):
    if not assets:
        return []
    end = next((i for i, row in enumerate(table) if row and TANGIBLE.ASSETS_TOTAL.fullmatch(TANGIBLE.label(row[0][2]))), None)
    if end is None:
        return []
    closing = [row for row in table[end + 1:] if row and TANGIBLE.ASSETS_CLOSE.fullmatch(TANGIBLE.label(row[0][2]))]
    if len(closing) != 1:
        return []
    proofs = []
    for column, total, _ in TANGIBLE.figures(TABLES, table[end]):
        current_date = TANGIBLE.dated_column(TABLES, table[:end], column, period)
        headers = {text for row in table[:5] for left, right, text in row if left <= column < right}
        annual_heading = (annual and period.endswith("-12-31") and
                          {value for value in headers if re.fullmatch(r"(?:19|20)\d{2}", value)} == {period[:4]} and
                          not any(TABLES.DATE.search(value) for value in headers))
        if not current_date and not annual_heading:
            continue
        equal_assets = TANGIBLE.anchored_amount(TABLES, closing[0], column)
        if equal_assets is None or equal_assets[1] != total:
            continue
        for scale in TANGIBLE.scales(TABLES, table, end):
            if total * scale != assets:
                continue
            common_equity = equity_proof(raw_rows[end + 1:], column, scale, common_book)
            if common_equity is None:
                continue
            deductions = [proof for i, row in enumerate(raw_rows[:end], 1) if row
                          and (kind := classify(row[0][2])) in ("combined", "goodwill", "other", "core-deposit-intangible", "servicing")
                          and (proof := amount_row(row, column, scale, i, kind)) is not None]
            kinds = Counter(row["kind"] for row in deductions if row["kind"] != "servicing")
            if kinds not in ({"goodwill": 1, "other": 1}, {"goodwill": 1, "core-deposit-intangible": 1}, {"combined": 1}):
                continue
            proofs.append({"scale": scale, "column": column + 1, "anchoredTotalAssets": assets,
                           "filedCommonEquity": common_equity, "annualYearOnlyHeading": bool(not current_date),
                           "deductions": deductions, "narrowCoreDeposit": "core-deposit-intangible" in kinds})
    return proofs


def stated_proofs(table, raw_rows, period, common_book):
    result = []
    opening = None
    for i, line in enumerate(table):
        if not line:
            continue
        label = TANGIBLE.label(line[0][2])
        if TANGIBLE.COMMON_EQUITY.fullmatch(label):
            opening = i
        if opening is None or not 1 < i - opening <= 14 or not TANGIBLE.TANGIBLE.fullmatch(label.removeprefix("non-gaap ")):
            continue
        for column, final, _ in TANGIBLE.figures(TABLES, line):
            initial = TANGIBLE.anchored_amount(TABLES, table[opening], column)
            if initial is None or not TANGIBLE.dated_column(TABLES, table[:opening], column, period):
                continue
            adjustments = []
            for j in range(opening + 1, i):
                if not raw_rows[j] or TANGIBLE.label(raw_rows[j][0][2]) in ("adjustments", "less"):
                    continue
                adjustment = TANGIBLE.anchored_amount(TABLES, raw_rows[j], column)
                kind = classify(raw_rows[j][0][2])
                if adjustment is None or not kind:
                    break
                adjustments.append((j + 1, kind, abs(adjustment[1]), raw_rows[j][0][2], adjustment[2]))
            else:
                for scale in TANGIBLE.scales(TABLES, table, opening):
                    common = initial[1] - sum(x[2] for x in adjustments if x[1] in ("preferred", "minority"))
                    if common * scale != common_book or initial[1] - sum(x[2] for x in adjustments) != final:
                        continue
                    if final <= 0 or not any(x[1] in ("goodwill", "other", "combined", "goodwill-and-core-deposit-intangible")
                                             for x in adjustments):
                        continue
                    result.append({"scale": scale, "column": column + 1, "row": i + 1,
                                   "reportedTangibleCommonEquity": int(final * scale),
                                   "deductions": [{"row": row, "kind": kind, "amount": int(value * scale),
                                                   "label": name, "printed": printed}
                                                  for row, kind, value, name, printed in adjustments]})
    return result


def statement_recovery(tables, text, period, book, shares, facts, annual=False):
    assets = facts.get("Assets", [])
    proof_balances, proof_stated = [], []
    for table_number, raw in enumerate(tables, 1):
        table = normalized_table(raw)
        if len(assets) == 1:
            proof_balances.extend({"table": table_number, **row}
                                  for row in balance_proofs(table, raw, period, book, assets[0], annual))
        proof_stated.extend({"table": table_number, **row} for row in stated_proofs(table, raw, period, book))
    admission, issues = [], set()
    placement = SERVICING_PLACEMENT.search(text)
    retention = placement or TANGIBLE.INCLUDES_SERVICING.search(text)
    stated_values = {row["reportedTangibleCommonEquity"] for row in proof_stated}
    for balance in proof_balances:
        deductions = balance["deductions"]
        if balance["narrowCoreDeposit"]:
            narrowed = sum(row["amount"] for row in deductions if row["kind"] != "servicing")
            if book - narrowed not in {row["reportedTangibleCommonEquity"] for row in proof_stated
                                       if any(x["kind"] == "goodwill-and-core-deposit-intangible" for x in row["deductions"])}:
                issues.add("core-deposit-line-lacks-matching-issuer-tangible-reconciliation")
                continue
        amounts = [{**row, "kind": "other"} if row["kind"] == "core-deposit-intangible" else row for row in deductions]
        result = BANK.canonical({"deductions": amounts}, book, facts, retention or balance["narrowCoreDeposit"])
        if result["status"] != "reconciled":
            issues.add(result["status"])
            continue
        tce = result["tangibleCommonEquity"]
        if balance["narrowCoreDeposit"] and not retention and "filing-explicitly-retains-mortgage-servicing" in result["scope"]:
            result["scope"].remove("filing-explicitly-retains-mortgage-servicing")
            result["scope"].append("filed-deduction-ties-to-goodwill-and-core-deposit-intangible")
        # An issuer aggregate can differ from the sum of whole-unit statement balances by one printed unit.
        if any(abs(amount - tce) > balance["scale"] for amount in stated_values):
            issues.add("published-issuer-tangible-reconciliation-disagrees-with-balance-sheet")
            continue
        admission.append({**result, "commonBook": book, "fiscalShares": shares, "tangibleBookPerFiscalShare": tce / shares,
                          "balanceSheet": balance, "issuerTangibleReconciliations": proof_stated,
                          "issuerAmountsMinusComponentBookUsd": sorted({amount - tce for amount in stated_values}),
                          "servicingPlacementFromOriginal": retention[0] if retention else None})
    if len({row["tangibleCommonEquity"] for row in admission}) != 1:
        if len({row["tangibleCommonEquity"] for row in admission}) > 1:
            issues.add("multiple-tangible-totals-from-original")
        return {"status": "unresolved", "reasons": sorted(issues) or ["no-matching-dated-assets-common-equity-and-deduction-lines"],
                "balanceSheetCandidates": len(proof_balances), "issuerTangibleReconciliations": proof_stated}
    return admission[0]


def replay():
    dependencies = {}

    def receipt(name):
        value, dependencies[name] = SOURCE.receipt(name)
        return value

    original, shares, scope = (receipt(name) for name in (TANGIBLE_RECEIPT, SHARE_RECEIPT, SCOPE_RECEIPT))
    if (original["dependencySha256"][SHARE_RECEIPT] != dependencies[SHARE_RECEIPT] or
            scope["dependencySha256"][TANGIBLE_RECEIPT] != dependencies[TANGIBLE_RECEIPT]):
        raise ValueError("Capital recovery inputs differ from the frozen scope and share evidence")
    source_details = json.loads(SOURCE.archived(original["detail"]))
    source_docs = json.loads(SOURCE.archived(original["documents"]))
    paired_shares = {(group["decisionAt"], *SOURCE.key(row["formation"])): row for group in
                     json.loads(SOURCE.archived(shares["detail"])) for row in group["cases"]}
    scopes = {(group["decisionAt"], item["cik"]): item for group in
              json.loads(SOURCE.archived(scope["detail"])) for item in group["cases"]}

    @lru_cache(maxsize=3)
    def read_filing(accession):
        document = source_docs[accession]
        raw = SOURCE.archived(document["compressedSha256"])
        if SOURCE.digest(raw) != document["originalSha256"]:
            raise ValueError(f"Original filing checksum differs at {accession}")
        return document, TABLES.FilingTables(raw).tables, " ".join(SOURCE.NOTES.visible_blocks(raw))

    data, counts = [], []
    for cohort in source_details:
        decision = cohort["decisionAt"]
        new, counter = [], Counter()
        for case in cohort["cases"]:
            if not case["bothBankLinksAndEarnings"]:
                continue
            identity = decision, case["cik"], case["key"]
            scope_row = scopes[decision, case["cik"]]
            pair = paired_shares[identity]
            if not SOURCE.pair_has_capital(pair) or not scope_row["bothEndpointsHaveCommonBookAndShares"]:
                raise ValueError(f"Scope and share evidence do not close for {identity}")
            previous = all(case[side]["status"] == "reconciled" for side in ("formation", "target"))
            if previous != scope_row["tangibleEarningsAndBankLinks"]:
                raise ValueError(f"Original scope and tangible measurements disagree at {identity}")
            if previous:
                counter["previouslyReconciled"] += 1
                continue
            results = {}
            for side in ("formation", "target"):
                raw = case[side]
                if raw["status"] not in UNRESOLVED:
                    results[side] = {"status": raw["status"], "filing": raw["filing"]}
                    if raw["status"] == "reconciled":
                        results[side].update({field: raw[field] for field in (
                            "commonBook", "fiscalShares", "tangibleCommonEquity", "tangibleBookPerFiscalShare")})
                        results[side]["fromOriginalTangibleReceipt"] = True
                    continue
                filing = raw["filing"]
                if not SOURCE.safe_source(case["cik"], filing) or not SOURCE.eligible(filing, decision, side):
                    raise ValueError(f"Original registration and source dates disagree at {identity}")
                source, tables, text = read_filing(filing["accession"])
                if (source["source"] != filing["source"] or source["cik"] != case["cik"] or
                        source["period"] != filing["periodEnd"]):
                    raise ValueError(f"Different original filing for {identity}")
                basis = pair[side]
                recovery = statement_recovery(tables, text, filing["periodEnd"], basis["book"], basis["shares"],
                                              raw["instantTaggedDollars"], filing["form"] == "10-K")
                results[side] = {**recovery, "previousStatus": raw["status"], "filing": filing,
                                 "compressedSha256": source["compressedSha256"], "originalSha256": source["originalSha256"]}
                counter["endpointsNewlyReconciled"] += recovery["status"] == "reconciled"
            recovered = all(row["status"] == "reconciled" for row in results.values())
            counter["pairsScreened"] += 1
            counter["additionalMatchedHistories"] += recovered
            counter["additionalWithExternalBankCombination"] += recovered and scope_row["externalBankCombination"]
            new.append({"cik": case["cik"], "key": case["key"], "ticker": case["ticker"], "additionalMatchedHistory": recovered,
                        "externalBankCombination": scope_row["externalBankCombination"], **results})
        periods = {key: cohort[key] for key in ("decisionAt", "formationPeriod", "targetPeriod")}
        counts.append({**periods, "pairsScreened": counter["pairsScreened"], "previouslyReconciled": counter["previouslyReconciled"],
                       "endpointsNewlyReconciled": counter["endpointsNewlyReconciled"],
                       "additionalMatchedHistories": counter["additionalMatchedHistories"],
                       "additionalWithExternalBankCombination": counter["additionalWithExternalBankCombination"],
                       "totalMatchedHistories": counter["previouslyReconciled"] + counter["additionalMatchedHistories"]})
        data.append({**periods, "cases": new})
    return {"schemaVersion": 1, "mode": "original-bank-tangible-equity-recovery", "dependencySha256": dependencies,
            "policy": "Preserve the frozen pairs and read the original dated consolidated balance sheet on the same common book "
                      "and total asset basis. Accept a narrow core deposit line only when a same-date issuer tangible book "
                      "reconciliation independently ties. Retain positive mortgage servicing either on its own line or with "
                      "explicit filed placement outside deducted intangibles. Keep discrepancies between whole-unit "
                      "balance-sheet totals and the issuer reconciliation visible. Qualification also requires earnings and bank links.",
            "formations": counts,
            "additionalMatchedHistories": sum(group["additionalMatchedHistories"] for group in counts),
            "additionalWithExternalBankCombination": sum(group["additionalWithExternalBankCombination"] for group in counts),
            "detail": SOURCE.store(data)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=Path("research/valuation/bank-tangible-recovery-receipt.json"))
    args = parser.parse_args()
    report = replay()
    args.output.write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps({"additionalMatchedHistories": report["additionalMatchedHistories"],
                      "formations": report["formations"]}, indent=2))
