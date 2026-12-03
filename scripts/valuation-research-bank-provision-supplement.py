"""Reconcile remaining consolidated provision periods against original income statements."""

import argparse
from collections import Counter
from functools import lru_cache
import json
from pathlib import Path
import re
import runpy


PARENT = runpy.run_path(str(Path(__file__).with_name("valuation-research-bank-filing-scope-parent.py")))
SOURCE = PARENT["SOURCE"]
CREDIT = PARENT["CREDIT"]
FUNDAMENTALS = PARENT["FUNDAMENTALS"]
SUPPLEMENT = PARENT["SUPPLEMENT"]
REVERSAL = r"(?:(?:\((?:recapture|reversal) of\)|(?:recapture|reversal) of) )?"
PROVISION = (rf"{REVERSAL}provision(?: for {REVERSAL}(?:credit|loan) losses)?"
             r"|credit loss expense(?: \(benefit\))?")
NET = r"net interest(?: and loan fee)? income(?: \(loss\))?"
BEFORE = re.compile(rf"{NET}(?: before (?:{PROVISION}))?", re.I)
AFTER = re.compile(rf"{NET} after (?:{PROVISION})", re.I)
PROVISION_ROW = re.compile(rf"(?:{PROVISION})", re.I)
NET_INCOME = re.compile(r"(?:net (?:income|earnings|loss)(?: \((?:loss|income)\))?"
                        r"(?: attributable to (?:the company|[\w .,&’'-]+))?)", re.I)
EXTRA_ORIGINAL = "0001193125-14-080427"


def amount_at(row, column):
    get_amount = PARENT["STRESS"].amount_at
    if any(left == column and right == column + 1 and label == "$" for left, right, label in row):
        return get_amount(row, column + 1)
    return get_amount(row, column)


def dated_provision(tables, before, after, net_income, period_end, quarters):
    candidates = []
    for index, table in enumerate(tables, 1):
        lines = [(i, row) for i, row in enumerate(table) if row]
        for (at, opening), (expense_at, expense), (close_at, closing) in zip(lines, lines[1:], lines[2:]):
            if (not BEFORE.fullmatch(opening[0][2]) or not PROVISION_ROW.fullmatch(expense[0][2])
                    or not AFTER.fullmatch(closing[0][2])):
                continue
            income_rows = [(i, row) for i, row in lines if close_at < i <= close_at + 40 and NET_INCOME.fullmatch(row[0][2])]
            for col, _, _ in expense[1:]:
                amounts = [amount_at(row, col) for row in (opening, expense, closing)]
                if any(amount is None for amount in amounts) or amounts[0] - amounts[2] != amounts[1]:
                    continue
                period = SOURCE.TABLES.column_period(table[:at], col)
                if period and period != (period_end, quarters):
                    continue
                for scale in (1, 1_000, 1_000_000):
                    if (amounts[0] * scale, amounts[2] * scale) != (before, after):
                        continue
                    income_anchors = [i + 1 for i, row in income_rows
                                      if (value := amount_at(row, col)) is not None and value * scale in net_income]
                    if not income_anchors:
                        continue
                    candidates.append({"amountUsd": int(amounts[1] * scale), "table": index, "column": col + 1,
                                       "displayScale": scale, "netInterestBeforeUsd": int(before),
                                       "netInterestAfterUsd": int(after), "incomeAnchorRows": income_anchors,
                                       "rows": [{"row": i + 1, "label": row[0][2]} for i, row in (
                                           (at, opening), (expense_at, expense), (close_at, closing))]})
    return candidates[0] if len({item["amountUsd"] for item in candidates}) == 1 else None


def replay(directory, original=None):
    deps = {}

    def receipt(name):
        data, deps[name] = SOURCE.receipt(name)
        return data

    credit, freeze = (receipt(name) for name in (CREDIT, FUNDAMENTALS))
    docs = {}
    for name, field in PARENT["SOURCES"].items():
        docs.update(json.loads(SOURCE.archived(receipt(name)[field])))
    docs.update(receipt(SUPPLEMENT)["restoredOriginals"])
    for name in (FUNDAMENTALS, SUPPLEMENT, *PARENT["SOURCES"]):
        if credit["dependencySha256"][name] != deps[name]:
            raise ValueError(f"Expanded provisions differ from the frozen input: {name}")
    if original and original["dependencySha256"] != deps:
        raise ValueError("Supplemental provision replay uses different frozen inputs")
    supplemental = {}

    @lru_cache(maxsize=4)
    def read_tables(access, url, cik):
        if access == EXTRA_ORIGINAL:
            if original:
                pin = original["supplementalDocuments"][access]
            else:
                body, ref = SOURCE.stage_html(directory / f"{access}.html.gz")
                pin = {"source": url, "compressedSha256": ref, "originalSha256": SOURCE.digest(body)}
            supplemental[access] = docs[access] = pin
        body, pin = PARENT["original_document"]({"accession": access, "source": url}, cik, docs)
        return SOURCE.TABLES.FilingTables(body).tables, pin

    issuers, counts, output = {}, Counter(), []
    for case in json.loads(SOURCE.archived(credit["detail"])):
        cik, decision = (case[key] for key in ("cik", "decisionAt"))
        provisions = case["consolidatedCreditProvision"]
        if all(endpoint["trailingProvisionUsd"] is not None for endpoint in provisions.values()):
            counts["previouslyReconciledHistories"] += 1
            continue
        if cik not in issuers:
            issuer = json.loads(SOURCE.archived(freeze["sources"][cik]["facts.json.gz"]))
            if int(issuer["cik"]) != int(cik):
                raise ValueError(f"SEC Company Facts issuer differs from frozen filing: {cik}")
            issuers[cik] = issuer["facts"]["us-gaap"]
        for side, endpoint in provisions.items():
            parts = endpoint["periodComponents"]
            if endpoint["trailingProvisionUsd"] is not None:
                continue
            for part in parts.values():
                if "amountUsd" in part:
                    continue
                filing, start, end = (part[key] for key in ("filing", "periodStart", "periodEnd"))
                access = filing["accession"]
                if not SOURCE.safe_source(cik, filing) or not SOURCE.eligible(filing, decision, side):
                    raise ValueError(f"Provision statement falls outside the original vintage: {access}")

                def values(tag):
                    return SOURCE.fact_values(issuers[cik], tag, "USD", access, start, end)

                before = values("InterestIncomeExpenseNet")
                after = values("InterestIncomeExpenseAfterProvisionForLoanLoss")
                net_income = values("NetIncomeLoss") | values("ProfitLoss")
                counts["provisionPeriodsReviewed"] += 1
                if len(before) != 1 or len(after) != 1 or not net_income:
                    counts["unverifiedStatementTags"] += 1
                    continue
                elapsed_months = (int(end[:4]) - int(start[:4])) * 12 + int(end[5:7]) - int(start[5:7]) + 1
                if elapsed_months not in (3, 6, 9, 12):
                    raise ValueError(f"Unexpected provision duration for {access}: {start} to {end}")
                tables, pin = read_tables(access, filing["source"], cik)
                result = dated_provision(tables, next(iter(before)), next(iter(after)), net_income, end, elapsed_months // 3)
                if result is None:
                    counts["unverifiedFiledProvision"] += 1
                    continue
                part.update(status="reconciled-original-consolidated-statement", **result,
                            originalStatement={key: pin[key] for key in ("source", "compressedSha256", "originalSha256")})
                counts["provisionPeriodsReconciled"] += 1
            if not all("amountUsd" in part for part in parts.values()):
                continue
            if set(parts) == {"current", "comparative", "annual"}:
                endpoint["trailingProvisionUsd"] = parts["current"]["amountUsd"] + parts["annual"]["amountUsd"] - parts[
                    "comparative"]["amountUsd"]
            elif set(parts) == {"current"} and parts["current"]["filing"]["form"] == "10-K":
                endpoint["trailingProvisionUsd"] = parts["current"]["amountUsd"]

        counts["historiesReviewed"] += 1
        counts["newlyReconciledHistories"] += all(e["trailingProvisionUsd"] is not None for e in provisions.values())
        output.append({key: case[key] for key in ("ticker", "cik", "decisionAt", "consolidatedCreditProvision")})

    return {"schemaVersion": 1, "mode": "filing-scope-consolidated-provision-supplement",
            "dependencySha256": deps, "supplementalDocuments": supplemental, "counts": dict(counts),
            "policy": "Keep the original matched provision histories. For remaining periods, tie a signed provision "
                      "expense, recapture, or zero to the before- and after-provision interest anchors on the original "
                      "consolidated income statement. Verify the consolidated net income and the exact filing and duration. "
                      "Preserve all still-unverified components in the history denominator.",
            "detail": SOURCE.store(output)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, default=Path(".valuation-backtest/bank-roster/credit/new-originals"))
    parser.add_argument("--source-receipt", type=Path)
    parser.add_argument("--output", type=Path, default=Path("research/valuation/bank-filing-scope-provision-supplement-receipt.json"))
    args = parser.parse_args()
    report = replay(args.directory, json.loads(args.source_receipt.read_text()) if args.source_receipt else None)
    args.output.write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report["counts"], indent=2))
