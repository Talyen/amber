"""Review the filed scope and reporting changes in near-eligible operating cases."""

import argparse
from datetime import datetime
from decimal import Decimal
import json
from pathlib import Path
import re
import runpy


CASH = runpy.run_path(str(Path(__file__).with_name("valuation-research-operating-cash-originals.py")))
STATEMENTS = CASH["STATEMENTS"]
ORIGINAL_CASH = "operating-cash-components-receipt"
IDEX = "0000832101-20-000007"
CINTAS = "0000723254-20-000025"


def original(access, documents, statements):
    doc = documents[access]
    raw = STATEMENTS["read_archive"](doc["html"], decode=False)
    if STATEMENTS["DIGEST"](raw) != doc["htmlSha256"]:
        raise ValueError("Operating scope note source differs from its archived original")
    return doc, raw, " ".join(STATEMENTS["NOTES"]["BLOCKS"](raw)), statements[access]


def passage(text, pattern):
    result = re.search(pattern, text, re.I)
    if not result:
        raise ValueError(f"The original scope or comparability note changed: {pattern}")
    return result


def table_amount(row):
    values = [parsed[0] for index in range(len(row) - 1) if (
        parsed := STATEMENTS["TABLES"]["number"](row[1:], index)) is not None]
    if len(values) != 1 or values[0] != int(values[0]):
        raise ValueError("Expected one printed whole-thousand amount")
    return int(values[0]) * 1000


def idex_review(doc, raw, text, originals):
    closing = passage(text, r"On (?P<date>July 18, 2019), the Company acquired the stock of Velcora Holding AB")["date"]
    retirement = passage(text, r"On (?P<date>September 3, 2019), the Company settled the debt assumed in the Velcora acquisition "
                         r"and incurred a loss on early retirement of \$(?P<millions>[\d.]+) million")
    ppa = {}
    fields = {"Current assets, net of cash acquired", "Total assets acquired", "Current liabilities",
              "Long-term borrowings", "Deferred income taxes", "Other noncurrent liabilities", "Net assets acquired"}
    tables = STATEMENTS["ALIGNED"]["aligned_tables"](type("Parser", (), STATEMENTS["TABLES"]), raw)
    for table_no, table in enumerate(tables, 1):
        labelled = {CASH["label"](row): row for row in table if row}
        if not fields <= set(labelled):
            continue
        if ppa or not any(re.search(r"\bin thousands\b", cell, re.I) for row in table[:4] for _, _, cell in row):
            raise ValueError("Expected one identified Velcora purchase table in thousands")
        ppa = {field: table_amount(labelled[field]) for field in sorted(fields)}
        ppa["table"] = table_no
    if not ppa or sum(ppa[key] for key in ("Total assets acquired", "Current liabilities", "Long-term borrowings",
                                           "Deferred income taxes", "Other noncurrent liabilities")) != ppa["Net assets acquired"]:
        raise ValueError("IDEX purchase net assets do not close")
    reported = originals["2019-12-31"]
    debt = -ppa["Long-term borrowings"]
    cash = reported["acquisitionCashPaidUsd"]
    if not reported["investingCashSubtotalReconciled"] or cash != ppa["Net assets acquired"] or debt <= 0:
        raise ValueError("IDEX purchase note does not match the original cash statement")
    taxes = passage(text, r"prepaid income taxes, recorded within Other current assets on the Consolidated Balance Sheets")
    detail = passage(text, r"Supplemental pro forma information has not been provided as the acquisitions did not have a material impact "
                     r"on the Company[’']s consolidated results of operations individually or in the aggregate")
    return {"cik": doc["cik"], "accession": doc["accession"], "source": doc["source"], "acceptedAt": doc["catalogAcceptedAt"],
            "kind": "debt-inclusive-acquisition-scope",
            "completedOn": datetime.strptime(closing, "%B %d, %Y").date().isoformat(), "cashPaidUsd": cash,
            "assumedDebtAtAcquisitionUsd": debt, "cashAndAssumedDebtAtAcquisitionUsd": cash + debt,
            "acquiredDebtRetirementDate": datetime.strptime(retirement["date"], "%B %d, %Y").date().isoformat(),
            "reportedLossOnEarlyRetirementUsd": CASH["usd"](Decimal(retirement["millions"])),
            "purchaseTable": ppa,
            "scopePolicy": "Use cash and assumed debt for the materiality screen. Keep purchase cash, opening debt and other "
                           "working-capital adjustments on their original reported bases.",
            "remaining": ["acquired-results-not-separately-disclosed", "other-current-assets-include-prepaid-income-taxes",
                          "accrued-expenses-mix-tax-interest-leases-and-contingent-consideration"],
            "originalNotes": [detail[0], retirement[0], taxes[0]]}


def cintas_review(doc, _raw, text, originals):
    effective = passage(text, r"We adopted ASU 2014-09, and all the related amendments, effective "
                        r"(?P<date>June 1, 2018) using the modified retrospective method")
    no_cash_effect = passage(text, r"The adoption of ASU 2014-09 did not have a material impact on our consolidated "
                             r"statements? of comprehensive income and had no impact to the Company[’']s operating cash flow")
    balances = passage(text, r"As of May 31, 2020, the current and noncurrent assets related to deferred commissions totaled "
                        r"\$([\d.]+) million and \$([\d.]+) million, respectively\. As of May 31, 2019, the current and "
                        r"noncurrent assets related to deferred commissions totaled \$([\d.]+) million and \$([\d.]+) million")
    amortization = passage(text, r"We recorded amortization expense related to deferred commissions of \$([\d.]+) million "
                            r"and \$([\d.]+) million during the fiscal years ended May 31, 2020 and 2019")
    inventory = passage(text, r"Uniforms and other rental items in service are valued at cost less amortization, "
                        r"calculated using the straight-line method")
    reviews = []
    for end in ("2018-05-31", "2019-05-31", "2020-05-31"):
        [rental] = [row for row in originals[end]["cashRows"] if row["label"] == "Uniforms and other rental items in service"]
        [mixed] = [row for row in originals[end]["cashRows"] if row["label"].startswith("Prepaid expenses and other current assets")]
        detail = {"periodEnd": end, "rentalInventoryCashFlow": rental, "mixedPrepaidAndContractCostCashFlow": mixed}
        if end >= "2019-05-31":
            index = 0 if end == "2020-05-31" else 2
            amounts = balances.groups()[index:index + 2] + (amortization[1 if index == 0 else 2],)
            detail.update(dict(zip(("deferredCommissionsCurrentUsd", "deferredCommissionsNoncurrentUsd", "commissionAmortizationUsd"),
                                   map(CASH["usd"], amounts))))
        reviews.append(detail)
    return {"cik": doc["cik"], "accession": doc["accession"], "source": doc["source"], "acceptedAt": doc["catalogAcceptedAt"],
            "kind": "contract-cost-accounting-transition",
            "effectiveOn": datetime.strptime(effective["date"], "%B %d, %Y").date().isoformat(),
            "method": "modified-retrospective", "adoptionEffectOnConsolidatedOperatingCashUsd": 0,
            "originalNotes": [effective[0], no_cash_effect[0], inventory[0]], "cashReview": reviews,
            "remaining": ["prepaid-cash-movement-includes-current-and-noncurrent-capitalized-commissions",
                          "historical-contract-cost-basis-across-adoption-unreconciled"]}


def replay():
    _, documents, hashes = CASH["inputs"]()
    receipt, hashes[ORIGINAL_CASH] = STATEMENTS["load_receipt"](ORIGINAL_CASH)
    if any(hashes[name] != expected for name, expected in receipt["dependencySha256"].items()):
        raise ValueError("Original cash scope review uses different frozen sources")
    statements = STATEMENTS["read_archive"](receipt["detail"])["statements"]
    cases = [idex_review(*original(IDEX, documents, statements)), cintas_review(*original(CINTAS, documents, statements))]
    return {"schemaVersion": 1, "mode": "operating-cash-original-scope-and-contract-cost-review",
            "dependencySha256": hashes, "cases": cases}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    result = replay()
    with args.output.open("x") as handle:
        json.dump(result, handle, indent=2)
        handle.write("\n")
