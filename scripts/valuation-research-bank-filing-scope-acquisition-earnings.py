"""Replay acquisition earnings disclosures on the original bank outcome windows."""

import argparse
from collections import Counter, defaultdict
from datetime import date
from decimal import Decimal
import importlib.util
import json
from pathlib import Path
import re


SPEC = importlib.util.spec_from_file_location("bank_acquisition_scope", Path(__file__).with_name(
    "valuation-research-bank-filing-scope-acquisitions.py"))
SCOPE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SCOPE)
SOURCE = SCOPE.SOURCE
PURCHASE_SCOPE = "bank-filing-scope-acquisition-complete-scope-receipt"
REGISTRATION = "bank-filing-scope-acquisition-earnings-registration"
PRO_FORMA = "combined-pro-forma"
ACTUAL = "actual-combined"
SEPARATE_UNAVAILABLE = "acquired-operations-results-unavailable"
PRO_FORMA_UNAVAILABLE = "combined-pro-forma-not-disclosed"
PRETAX = "pretax-acquisition-expense"
AFTER_TAX = "after-tax-pro-forma-adjustment"
OBSERVATION_GROUPS = {
    "Availability": {SEPARATE_UNAVAILABLE, PRO_FORMA_UNAVAILABLE},
    "Income": {PRO_FORMA, ACTUAL},
    "Cost": {PRETAX, AFTER_TAX},
}


def transaction_key(event):
    return event["cik"], event["counterparty"], event["legalClosing"]


def original_evidence(body, amount, field=None):
    pattern = amount["anchor"]
    observations = list(re.finditer(pattern, body, re.I))
    if not observations:
        raise ValueError(f"The original acquisition disclosure changed: {pattern}")
    if not field:
        return observations[0][0]
    selected = {(match["value"], match["unit"] or "dollars") for match in observations}
    if len(selected) != 1:
        raise ValueError(f"Conflicting original amounts for {field}")
    value, unit = selected.pop()
    numeric = Decimal(value.replace(",", ""))
    scale = {"million": 1_000_000, "thousand": 1_000, "dollars": 1}[unit.lower()]
    amount_usd = numeric * scale
    if amount_usd != int(amount_usd):
        raise ValueError("Original narrative amounts must resolve to dollars")
    precision = max(1, int(Decimal(1).scaleb(numeric.as_tuple().exponent) * scale))
    return {field: int(amount_usd), "printedValue": value, "printedUnit": unit, "reportedPrecisionUsd": precision,
            "evidence": observations[0][0]}


def check_period(start, end, report_period):
    if not date.fromisoformat(start) <= date.fromisoformat(end) <= date.fromisoformat(report_period):
        raise ValueError("Acquisition disclosure period is outside the original filing window")


def income_columns(tables, text, spec, event, filing, seen_periods):
    table_number = spec["table"]
    if not 1 <= table_number <= len(tables):
        raise ValueError("The registered acquisition income table is absent")
    rows = tables[table_number - 1]
    header = " ".join(cell for row in rows[:6] for _, _, cell in row)
    if not re.search(spec["header"], header, re.I) or not re.search(r"\bin thousands\b", header, re.I):
        raise ValueError("Acquisition income table headings or units changed")
    narrative = original_evidence(text, spec)
    output = []
    for column in spec["columns"]:
        start, end = column["start"], column["end"]
        check_period(start, end, filing["filingPeriod"])
        kind = column["basis"]
        observation = {"basis": kind, "start": start, "end": end, "originalDisclosure": narrative}
        if kind == PRO_FORMA:
            assumption = spec["assumedClosing"]
            if not date.fromisoformat(assumption) <= date.fromisoformat(start):
                raise ValueError("Combined pro forma assumes consolidation no later than the reported period")
            observation["assumedClosing"] = assumption
        elif kind != ACTUAL or start != event["legalClosing"]:
            raise ValueError("Actual combined results must start on the original close for this disclosure")
        if (kind, start, end) in seen_periods:
            raise ValueError("Repeated acquisition earnings period in the same filing")
        if not re.search(rf"\b{end[:4]}\b", column["heading"]):
            raise ValueError("Acquisition earnings period differs from the printed column year")
        seen_periods.add((kind, start, end))
        numeric = {field: SCOPE.value_at(tables, {"table": table_number, "column": column["heading"]}, field,
                                         {"label": label}) for field, label in spec["fields"].items()}
        observation["measuresUsd"] = {field: item["displayed"] * 1_000 for field, item in numeric.items()}
        observation["filedRows"] = numeric
        output.append(observation)
    return output


def reviewed_version(raw, event, filing, specification):
    text = " ".join(SOURCE.NOTES.visible_blocks(raw))
    observations, periods = [], set()
    if any("table" in row for row in specification["observations"]):
        tables = SCOPE.ALIGNED.aligned_tables(SOURCE.TABLES, raw)
    for row in specification["observations"]:
        if "table" in row:
            observations.extend(income_columns(tables, text, row, event, filing, periods))
            continue
        basis = row["basis"]
        if basis in (SEPARATE_UNAVAILABLE, PRO_FORMA_UNAVAILABLE):
            observations.append({"basis": basis, "start": event["legalClosing"], "end": filing["filingPeriod"],
                                 "originalDisclosure": original_evidence(text, row)})
        elif basis in (PRETAX, AFTER_TAX):
            check_period(row["start"], row["end"], filing["filingPeriod"])
            expense = original_evidence(text, row, "amountUsd")
            observations.append({"basis": basis, "start": row["start"], "end": row["end"], **expense})
        else:
            raise ValueError(f"Unknown acquisition earnings basis: {basis}")
    return observations


def replay():
    acquisitions, acquisition_sha = SOURCE.receipt(PURCHASE_SCOPE)
    registration, keys_sha = SOURCE.receipt(REGISTRATION)
    if registration["schemaVersion"] != 1:
        raise ValueError("Unsupported bank acquisition earnings registration")
    transactions = {transaction_key(row): row for row in json.loads(SOURCE.archived(acquisitions["transactionReviews"]))}
    registered, counts, versions = set(), Counter(), defaultdict(list)
    for review in registration["transactions"]:
        key = transaction_key(review)
        original = transactions[key]
        available = {version["accession"]: version for version in original["versions"] if version["accession"]}
        if original.get("internalReorganization") or key in registered:
            raise ValueError("An acquisition earnings review must address one distinct external scope change")
        registered.add(key)
        reviewed_accessions = set()
        for spec in review["filings"]:
            filing = available[spec["accession"]]
            if filing["accession"] in reviewed_accessions:
                raise ValueError("Choose each original earnings disclosure once per scope change")
            reviewed_accessions.add(filing["accession"])
            raw = SOURCE.archived(filing["compressedSha256"])
            if SOURCE.digest(raw) != filing["originalSha256"]:
                raise ValueError("Original acquisition earnings filing has changed")
            try:
                observations = reviewed_version(raw, original, filing, spec)
            except ValueError as error:
                raise ValueError(f"{key[1]}, original {filing['accession']}: {error}") from error
            for kind, flags in OBSERVATION_GROUPS.items():
                counts[f"filingsWith{kind}Evidence"] += any(row["basis"] in flags for row in observations)
            pin = {field: filing[field] for field in ("accession", "filingPeriod", "filed", "source",
                                                       "originalSha256", "compressedSha256")}
            versions[key].append({**pin, "observations": observations})

    windows = {(row["decisionAt"], row["cik"]): row for row in json.loads(SOURCE.archived(acquisitions["detail"]))}
    credit_source, credit_sha = SOURCE.receipt(SCOPE.CREDIT)
    if acquisitions["dependencySha256"][SCOPE.CREDIT] != credit_sha:
        raise ValueError("The target filing ledger differs from the frozen acquisition histories")
    credit = json.loads(SOURCE.archived(credit_source["detail"]))
    outcomes = []
    for row in credit:
        decision, cik, ticker = (row[field] for field in ("decisionAt", "cik", "ticker"))
        history = windows[decision, cik]
        target = row["consolidatedCreditProvision"]["target"]["periodComponents"]["current"]["filing"]
        scope = []
        for event in history["originalPurchaseDisclosuresByTarget"]:
            if event["basis"] == "filed-internal-reorganization":
                continue
            key = cik, event["counterparty"], event["legalClosing"]
            disclosures = [item for item in versions.get(key, ()) if item["filed"] <= target["filed"]
                           and item["filingPeriod"] <= target["periodEnd"]]
            scope.append({"counterparty": key[1], "legalClosing": key[2],
                          "fdicTransactions": event["fdicTransactions"], "disclosuresByTarget": disclosures})
        counts["historiesReviewed"] += 1
        counts["historiesWithExternalScopeDisclosures"] += bool(scope)
        counts["historiesWithEarningsDisclosuresByTarget"] += any(event["disclosuresByTarget"] for event in scope)
        counts["historiesWithCombinedProFormaByTarget"] += any(
            observation["basis"] == PRO_FORMA for event in scope for filing in event["disclosuresByTarget"]
            for observation in filing["observations"])
        outcomes.append({"decisionAt": decision, "cik": cik, "ticker": ticker, "targetFiling": target,
                         "externalAcquisitionEarningsEvidence": scope,
                         "openScopeAmounts": history["unresolvedRegulatoryEvents"],
                         "matchedStandaloneEarnings": None})
    counts["distinctTransactionsWithEarningsReview"] = len(registered)
    entries = [{"cik": key[0], "counterparty": key[1], "legalClosing": key[2], "filings": data}
               for key, data in versions.items()]
    return {"schemaVersion": 1, "mode": "filing-scope-bank-acquisition-earnings-evidence",
            "dependencySha256": {PURCHASE_SCOPE: acquisition_sha, REGISTRATION: keys_sha, SCOPE.CREDIT: credit_sha},
            "policy": "Compare each disclosure within its original reporting period and filing vintage. Preserve combined "
                      "pro forma and actual consolidated observations as such. Retain exact versus rounded transaction costs "
                      "and their tax basis. Keep standalone earnings gaps open unless the source separately identifies them.",
            "counts": dict(counts), "sourceDisclosures": SOURCE.store(entries), "detail": SOURCE.store(outcomes)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=Path("research/valuation/bank-filing-scope-acquisition-earnings-receipt.json"))
    args = parser.parse_args()
    report = replay()
    args.output.write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report["counts"], indent=2))
