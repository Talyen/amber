"""Reconcile Cabot's dated maintenance program with original costs, cash and production."""

import argparse
from datetime import date, datetime
from decimal import Decimal
import json
from pathlib import Path
import re
import runpy


STATEMENTS = runpy.run_path(str(Path(__file__).with_name("valuation-research-cyclical-statements.py")))
STUDY = "cyclical-statement-review-receipt"
CATALOG = "cyclical-filing-intake"
CIK = "0000858470"
BUDGET = "0000858470-20-000004"
RESULTS = "0000858470-21-000008"
YEARS = range(2015, 2021)
BUDGET_PATTERN = (
    r"adopt its previously disclosed maintenance capital plan as the Company.s official budget for 2020\. "
    r"This plan is expected to deliver an average net production rate of approximately ([\d.]+) billion cubic feet "
    r"\(Bcf\) per day for the year from a capital program of \$(\d+) million\."
)
RESULT_PATTERN = (
    r"Cabot incurred a total of \$([\d.]+) million of capital expenditures in 2020 including "
    r"\$([\d.]+) million of drilling and facilities capital, \$([\d.]+) million of leasehold acquisition "
    r"capital, and \$([\d.]+) million of other capital\."
)


def read_document(pin):
    raw = STATEMENTS["read_archive"](pin["html"], decode=False)
    if STATEMENTS["DIGEST"](raw) != pin["htmlSha256"]:
        raise ValueError("Cabot source differs from its archived original")
    return raw


def blocks(raw):
    return " ".join(STATEMENTS["NOTES"]["BLOCKS"](raw))


def read_events(documents):
    catalog, digest = STATEMENTS["load_receipt"](CATALOG)
    ref = STATEMENTS["read_archive"](catalog["detail"])[CIK]["sources"][f"CIK{CIK}.json"]
    original = STATEMENTS["read_archive"](ref)
    if str(original["cik"]).zfill(10) != CIK or documents.keys() != {BUDGET, RESULTS}:
        raise ValueError("Cabot event sources must match the frozen SEC issuer and accession list")
    recent = original["filings"]["recent"]
    sources = {}
    for access, document in sorted(documents.items()):
        cover, exhibit = document["cover"], document["exhibit"]
        index = recent["accessionNumber"].index(access)
        prefix = f"https://www.sec.gov/Archives/edgar/data/{int(CIK)}/{access.replace('-', '')}/"
        basename = exhibit["source"].removeprefix(prefix)
        if (recent["form"][index] != "8-K" or cover["source"] != prefix + recent["primaryDocument"][index]
                or not re.fullmatch(r"[\w.-]+\.htm", basename)
                or not re.search(rb'href\s*=\s*["\']' + re.escape(basename.encode()) + rb'["\']', read_document(cover), re.I)):
            raise ValueError(f"Cabot's original cover must attach the event exhibit: {access}")
        sources[access] = {**document, "acceptedAt": recent["acceptanceDateTime"][index]}
    return digest, sources


def rows(table, pattern):
    return STATEMENTS["matching_rows"](table, re.compile(pattern, re.I))


def column(table, index, period):
    [result] = STATEMENTS["dated_columns"](table, index, period)
    return result


def read_value(row, ordinal, index, year_column, *, unlabeled=False):
    left, right, _ = year_column
    if unlabeled:
        row = [(0, 0, "Capital expenditure subtotal"), *row]
    found = STATEMENTS["original_value"](row, left, right, aligned=True)
    if not found:
        raise ValueError(f"Cabot's filed amount is missing or ambiguous at table {ordinal} row {index + 1}")
    value, col, printed = found
    return {"reported": str(value), "table": ordinal, "row": index + 1, "column": col + 1,
            "label": row[0][2], "printed": printed}


def amount(reading):
    return Decimal(reading["reported"])


def capex_detail(table, ordinal, end):
    [(first, _)] = rows(table, "drilling and facilities")
    [(exploration_at, exploration)] = rows(table, "exploration expenditures")
    [(total_at, total)] = rows(table, "total")
    year_column = column(table, first, end)
    if year_column[2] != 1000:
        raise ValueError("Cabot's MD&A capital table must use the published USD thousands scale")
    detail = {STATEMENTS["row_label"](row): read_value(row, ordinal, index, year_column)
              for index, row in enumerate(table[first:exploration_at - 1], first) if row}
    subtotal_at = exploration_at - 1
    subtotal = read_value(table[subtotal_at], ordinal, subtotal_at, year_column, unlabeled=True)
    expense = read_value(exploration, ordinal, exploration_at, year_column)
    combined = read_value(total, ordinal, total_at, year_column)
    if sum(map(amount, detail.values())) != amount(subtotal) or amount(subtotal) + amount(expense) != amount(combined):
        raise ValueError("Cabot's original MD&A expenditure table does not close")
    return {"filedComponents": detail, "filedCapitalSubtotal": subtotal, "filedExplorationCosts": expense,
            "filedCombinedSubtotal": combined}


def cash_detail(table, ordinal, end, financials):
    [(operating_at, operating)] = rows(table, "net cash provided by operating activities")
    year_column = column(table, operating_at, end)
    operating_trace = read_value(operating, ordinal, operating_at, year_column)
    anchor = STATEMENTS["exact_anchor"](amount(operating_trace), year_column[2], financials["operatingCashFlow"])
    if not anchor or anchor[0] != "USD" or anchor[3] != 1000:
        raise ValueError("Cabot's original cash statement did not reconcile to its operating cash tag")
    [(investment_at, _)] = rows(table, "cash flows from investing activities")
    dry_at, dry = rows(table, "exploratory dry hole cost")[0]
    capex_at, capex = rows(table, "capital expenditures")[0]
    if not dry_at < operating_at < investment_at < capex_at:
        raise ValueError("Cabot dry-hole expense addback and capital cash have different filed cash-flow sections")
    return {"filedOperatingCash": operating_trace, "filedCapexCash": read_value(capex, ordinal, capex_at, year_column),
            "filedExploratoryDryHoleAddback": read_value(dry, ordinal, dry_at, year_column)}


def production_detail(table, ordinal, end):
    year_column = column(table, rows(table, "production volumes")[0][0], end)
    fields = {"gasBcf": r"natural gas \(bcf\)", "equivalentBcfe": r"equivalents \(bcfe\)"}
    totals = {}
    for name, pattern in fields.items():
        [(index, row)] = rows(table, pattern)
        if len(row) == 1:
            index += 2
            row = table[index]
            if STATEMENTS["row_label"](row).lower() != "total":
                raise ValueError("Cabot's original production table must contain a labeled company total")
        totals[name] = read_value(row, ordinal, index, year_column)
    return totals


def annual_detail(raw, target, financials):
    end = target["periodEnd"]
    prior_end = f"{int(end[:4]) - 1}-12-31"
    indexed = list(enumerate(STATEMENTS["ALIGNED"]["aligned_tables"](type("Parser", (), STATEMENTS["TABLES"]), raw), 1))
    [(md_ordinal, md)] = [(i, table) for i, table in indexed if rows(table, "drilling and facilities")]
    [(cash_ordinal, cash)] = [(i, table) for i, table in indexed if rows(table, "cash flows from investing activities")
                              and rows(table, "exploratory dry hole cost")]
    [(balance_ordinal, balance)] = [(i, table) for i, table in indexed if rows(table, "accrued capital costs")]
    [(volume_ordinal, volume)] = [(i, table) for i, table in indexed if rows(table, "production volumes")
                                  and rows(table, r"equivalents \(bcfe\)")]
    reporting = capex_detail(md, md_ordinal, end)
    statement = cash_detail(cash, cash_ordinal, end, financials)
    production = production_detail(volume, volume_ordinal, end)
    [(at, accrued)] = rows(balance, "accrued capital costs")
    accruals = {period: read_value(accrued, balance_ordinal, at, column(balance, at, period))
                for period in (end, prior_end)}
    opening_less_closing = amount(accruals[prior_end]) - amount(accruals[end])
    property_row = reporting["filedComponents"].get("Property acquisitions")
    separate_cash_acquisitions = rows(cash, "acquisitions")
    property_reclass = None
    if property_row and amount(property_row):
        [(acquisition_at, acquisition)] = separate_cash_acquisitions
        property_reclass = read_value(acquisition, cash_ordinal, acquisition_at, column(cash, acquisition_at, end))
        if amount(property_row) != -amount(property_reclass):
            raise ValueError("Cabot property acquisition needs a matching separate cash statement row")
    property_outflow = -amount(property_reclass) if property_reclass else 0
    predicted = (amount(reporting["filedCapitalSubtotal"]) - property_outflow + opening_less_closing
                 + amount(statement["filedExploratoryDryHoleAddback"]))
    actual = -amount(statement["filedCapexCash"])
    if actual <= 0 or any(amount(value) <= 0 for value in production.values()):
        raise ValueError("Cabot requires reported capital outflows and positive production")
    return {
        "originalFiling": target, "spendingBasisUsdThousands": reporting, "cashFlowUsdThousands": statement,
        "production": production, "accruedCapitalCostsUsdThousands": accruals,
        "propertyAcquisitionCashOutsideCapex": property_reclass,
        "cashBridgeUsdThousands": {"openingLessClosingCapitalAccrual": int(opening_less_closing), "expectedCash": int(predicted),
                                  "reportedLessExpected": int(actual - predicted)},
    }


def available(accepted_at, decision_at):
    return datetime.fromisoformat(accepted_at.replace("Z", "+00:00")) < datetime.fromisoformat(decision_at.replace("Z", "+00:00"))


def replay(documents):
    statement_receipt, statements_sha = STATEMENTS["load_receipt"](STUDY)
    formations, filings, targets, _, frozen = STATEMENTS["inputs"]()
    if statement_receipt["dependencySha256"] != frozen:
        raise ValueError("The Cabot annual filing sources must agree with the formation freeze")
    statement_documents = STATEMENTS["read_archive"](statement_receipt["documents"])
    annuals = {}
    for access, target in sorted(targets.items(), key=lambda pair: pair[1]["periodEnd"]):
        year = target["periodEnd"][:4]
        if target["cik"] != CIK or int(year) not in YEARS:
            continue
        if year in annuals or not target["periodEnd"].endswith("-12-31"):
            raise ValueError("The Cabot program must use a single original December annual for each year")
        pin = statement_documents[access]
        row = annual_detail(read_document(pin), target, filings[access]["financials"])
        annuals[year] = {"originalHtmlSha256": pin["htmlSha256"], **row}
    if len(annuals) != len(YEARS):
        raise ValueError("Cabot's program review needs the six original annual statements")

    catalog_sha, sources = read_events(documents)
    [budget] = re.findall(BUDGET_PATTERN, blocks(read_document(sources[BUDGET]["exhibit"])), re.I)
    [result] = re.findall(RESULT_PATTERN, blocks(read_document(sources[RESULTS]["exhibit"])), re.I)
    actual_row = annuals["2020"]
    actual_md = actual_row["spendingBasisUsdThousands"]
    reported = [amount(actual_md["filedCapitalSubtotal"]), *(amount(actual_md["filedComponents"][label])
                for label in ("Drilling and facilities", "Leasehold acquisitions", "Other"))]
    release_diffs = [int(Decimal(displayed) * 1000 - filed) for displayed, filed in zip(result, reported)]
    if abs(release_diffs[0]) > 50 or any(abs(difference) >= 100 for difference in release_diffs):
        raise ValueError("Cabot's one-decimal earnings release differs materially from the detailed annual capital disclosure")
    if not re.search("implementation of our maintenance capital program in 2020",
                     blocks(read_document(statement_documents[actual_row["originalFiling"]["accession"]])), re.I):
        raise ValueError("Cabot must link the 2020 change in investing cash to the implemented program")
    earlier_gas = amount(annuals["2019"]["production"]["gasBcf"])
    actual_gas = amount(actual_row["production"]["gasBcf"])
    actual_total = amount(actual_md["filedCapitalSubtotal"])
    actual_period_end = date.fromisoformat(actual_row["originalFiling"]["periodEnd"])
    days = (actual_period_end - actual_period_end.replace(month=1, day=1)).days + 1
    gas_per_day = actual_gas / days
    coverage = []
    for formation in formations:
        for history in formation["histories"]:
            if history["issuer"]["cik"] != CIK:
                continue
            decision = formation["decisionAt"]
            years = [annual["filing"]["periodEnd"][:4] for annual in history["annuals"]]
            coverage.append({
                "decisionAt": decision, "trailingAnnualsReviewed": [year for year in years if year in annuals
                    and available(annuals[year]["originalFiling"]["acceptedAt"], decision)],
                "adopted2020BudgetPublished": available(sources[BUDGET]["acceptedAt"], decision),
                "actual2020ProgramPublished": available(actual_row["originalFiling"]["acceptedAt"], decision)
                    and available(sources[RESULTS]["acceptedAt"], decision),
            })
    return {
        "schemaVersion": 1, "mode": "cyclical-cabot-maintenance-program-cash-and-production",
        "dependencySha256": {STUDY: statements_sha, CATALOG: catalog_sha, **frozen}, "eventSources": sources,
        "annuals": annuals, "formations": coverage,
        "2020Program": {
            "budgetCapitalUsdMillions": int(budget[1]), "budgetGasBcfPerDay": budget[0],
            "incurredCapitalUsdThousands": int(actual_total), "incurredMinusBudgetUsdThousands": int(actual_total - int(budget[1]) * 1000),
            "totalCashCapitalUsdThousands": int(-amount(actual_row["cashFlowUsdThousands"]["filedCapexCash"])),
            "gasProducedBcf": str(actual_gas), "averageGasBcfPerDay": format(gas_per_day, ".4f"),
            "changeInAnnualGasProductionPct": format((actual_gas / earlier_gas - 1) * 100, ".4f"),
            "earningsReleaseLessDetailedAnnualUsdThousands": dict(zip(
                ("totalCapital", "drillingAndFacilities", "leaseholdAcquisitions", "other"), release_diffs
            )),
        },
        "scope": "The historical bridge retains capital categories, the exploration addback, the capital accrual change, "
                 "and remaining discrepancies. The official 2020 program provides an observed spending and production comparison. "
                 "The disclosures leave the sustaining share of drilling and facilities, acquisition-adjusted operating scope, "
                 "and a five-year sustaining series unresolved.",
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    sources = parser.add_mutually_exclusive_group(required=True)
    sources.add_argument("--intake", type=Path)
    sources.add_argument("--source-receipt", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    documents = json.loads((args.intake or args.source_receipt).read_bytes())
    result = replay(documents if args.intake else documents["eventSources"])
    with args.output.open("x") as output:
        json.dump(result, output, indent=2)
        output.write("\n")
