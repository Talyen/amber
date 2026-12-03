"""Reconcile CVR's original petroleum operating, maintenance and turnaround history."""

import argparse
from datetime import datetime
from decimal import Decimal
import json
from pathlib import Path
import re
import runpy


STATEMENTS = runpy.run_path(str(Path(__file__).with_name("valuation-research-cyclical-statements.py")))
STUDY = "cyclical-statement-review-receipt"
SOURCING = "cyclical-sustaining-source-review"
CIK = "0001376139"
YEARS = {
    2015: ("0001376139-16-000084", 185, 254),
    2016: ("0001376139-17-000019", 190, 201),
    2017: ("0001376139-18-000016", 189, 201),
    2018: ("0001376139-19-000011", 160, 201),
    2019: ("0001376139-20-000015", 107, 199),
    2020: ("0001376139-21-000021", 107, 191),
}
AS_FILED_SEGMENT_TABLES = {2016: 255, 2017: 243, 2018: 219}
REGION_NAMES = ("Coffeyville refinery", "Wynnewood refinery", "Other petroleum")
USD_MILLIONS = Decimal(1000000)
DECIMAL_PCT_4 = Decimal("0.0001")


def row_after(table, label, *, after=-1):
    matches = [(i, row) for i, row in enumerate(table) if i > after and row and re.fullmatch(
        label, STATEMENTS["row_label"](row), re.I)]
    if len(matches) != 1:
        raise ValueError(f"Expected one filed row for pattern {label}")
    return matches[0]


def cell(label, row, header, ordinal, row_index):
    left, right, _ = header
    value = STATEMENTS["original_value"](row, left, right)
    if value is None:
        raise ValueError(f"No unique amount in the filed {label} column")
    amount, col, printed = value
    dollars = amount * USD_MILLIONS
    if dollars != int(dollars):
        raise ValueError("The printed petroleum disclosure did not resolve to whole dollars")
    return {"valueUsd": int(dollars), "printed": printed, "table": ordinal, "row": row_index + 1,
            "column": col + 1, "label": row[0][2], "filedColumn": header[2]}


def year_span(table, year, stop):
    headers = [entry for row in table[:stop] for entry in row if entry[2] == str(year)]
    if len(headers) != 1 or not any(re.search(r"\bin millions\b", text, re.I) for row in table[:stop] for _, _, text in row):
        raise ValueError(f"The petroleum disclosure needs one year column in USD millions: {year}")
    return headers[0]


def segment_operating(table, ordinal, year):
    def section(name):
        heading, _ = row_after(table[:35], name)
        index = heading + 1
        row = table[index]
        if not row or row[0][2] != "Petroleum":
            raise ValueError("Petroleum must be the first segment in the original section")
        return cell("petroleum", row, year_span(table, year, 5), ordinal, index)

    revenue = section("Net sales")
    income = section(r"Operating (?:income(?: \(loss\))?|\(loss\) income)")
    return {"netSales": revenue, "operatingIncome": income,
            "operatingMarginPct": str((Decimal(income["valueUsd"]) * 100 / revenue["valueUsd"]).quantize(DECIMAL_PCT_4))}


def maintenance_and_growth(table, ordinal, year):
    headings = [cells for row in table[:6] for cells in row]
    [actual] = [item for item in headings if item[2] == f"{year} Actual"]
    if not any(text == "(in millions)" for _, _, text in headings):
        raise ValueError("The maintenance table needs the original displayed currency scale")
    if year >= 2018:
        columns = {heading: (left, right, heading) for left, right, heading in headings
                   if heading in ("Maintenance", "Growth", "Total") and actual[0] <= left < actual[1]}
        index, row = row_after(table, "Petroleum")
        components = [{name: cell(name, row, columns[name], ordinal, index)
                       for name in ("Maintenance", "Growth", "Total")}]
        consolidated_index, consolidated = row_after(table, "Total")
        accrued = cell("all-segment capital expenditure", consolidated, columns["Total"], ordinal, consolidated_index)
    else:
        segment_at, _ = row_after(table, r"Petroleum Business \(the Refining Partnership\)")
        segment_end, _ = row_after(table, r"Nitrogen Fertilizer Business \(the Nitrogen Fertilizer Partnership\)")
        components = []
        for region in REGION_NAMES:
            heading, _ = row_after(table[:segment_end], region, after=segment_at)
            lines = (("Maintenance", heading + 1), ("Growth", heading + 2), ("Total", heading + 3))
            component = {"region": region}
            for field, index in lines:
                label = STATEMENTS["row_label"](table[index])
                expected = field if field != "Total" else region + r" total capital(?: spending| excluding major scheduled turnaround expenses)"
                if not re.fullmatch(expected, label, re.I):
                    raise ValueError(f"The {region} maintenance, growth or subtotal row changed")
                component[field] = cell(field, table[index], actual, ordinal, index)
            components.append(component)
        subtotal_index, subtotal = row_after(table[:segment_end], r"Petroleum business total capital(?: spending| excluding major scheduled turnaround expenses)")
        accrued = None
        if sum(part["Total"]["valueUsd"] for part in components) != cell(
                "petroleum subtotal", subtotal, actual, ordinal, subtotal_index)["valueUsd"]:
            raise ValueError("Refinery capex components fail to close to the printed petroleum subtotal")
    if any(part["Maintenance"]["valueUsd"] + part["Growth"]["valueUsd"] != part["Total"]["valueUsd"] for part in components):
        raise ValueError("Petroleum maintenance and growth capex fail to close to their filed subtotal")
    return {"maintenanceCapitalUsd": sum(part["Maintenance"]["valueUsd"] for part in components),
            "growthCapitalUsd": sum(part["Growth"]["valueUsd"] for part in components),
            "filedComponents": components, "allSegmentCapital": accrued}


def statement_line(table, ordinal, year, pattern):
    index, row = row_after(table, pattern)
    return cell(pattern, row, year_span(table, year, 5), ordinal, index)


def replay():
    statements, statements_sha = STATEMENTS["load_receipt"](STUDY)
    source_review, source_sha = STATEMENTS["load_receipt"](SOURCING)
    formations, fiscal, _, _, frozen_hashes = STATEMENTS["inputs"]()
    if frozen_hashes != statements["dependencySha256"]:
        raise ValueError("The published statement ledger uses a different historical freeze")
    documents = STATEMENTS["read_archive"](statements["documents"])
    recast = source_review["sources"]["cvr2018-recast"]

    def read(pin, html="html"):
        raw = STATEMENTS["read_archive"](pin[html], decode=False)
        if STATEMENTS["DIGEST"](raw) != pin["htmlSha256"]:
            raise ValueError("CVR filing HTML differs from its archived source")
        return raw

    def tables(raw):
        return STATEMENTS["ALIGNED"]["aligned_tables"](type("Parser", (), STATEMENTS["TABLES"]), raw)

    recast_raw = read(recast, "compressedHtml")
    description = " ".join(STATEMENTS["NOTES"]["BLOCKS"](recast_raw))
    if not re.search(r"Effective January 1, 2019, CVR Energy, Inc\..{0,350}?specific to the Petroleum Segment "
                     r"from being expensed as incurred \(the direct expensing method\) to the deferral method", description, re.I):
        raise ValueError("The recast must identify the petroleum-only turnaround accounting change")
    recast_tables = tables(recast_raw)
    annuals = {}
    for year, (access, capital_table, operating_table) in YEARS.items():
        filing = fiscal[access]["filing"]
        if filing["periodEnd"] != f"{year}-12-31":
            raise ValueError("The registered CVR annual year differs from the filing period")
        originals = tables(read(documents[access]))
        investment = maintenance_and_growth(originals[capital_table - 1], capital_table, year)
        retrospective = year in (2016, 2017, 2018)
        input_tables = recast_tables if retrospective else originals
        income = segment_operating(input_tables[operating_table - 1], operating_table, year)
        as_filed = None
        if retrospective:
            table = AS_FILED_SEGMENT_TABLES[year]
            as_filed = segment_operating(originals[table - 1], table, year)
            if abs(as_filed["netSales"]["valueUsd"] - income["netSales"]["valueUsd"]) > 500_000:
                raise ValueError("The turnaround recast changed petroleum revenue beyond published precision")
        actual_cash = None
        if year >= 2016:
            cash_table = 102 if retrospective else 127
            cash = input_tables[cash_table - 1]
            turnarounds = statement_line(cash, cash_table, year, "Turnaround expenditures")
            gross = statement_line(cash, cash_table, year, "Capital expenditures")
            if turnarounds["valueUsd"] > 0 or gross["valueUsd"] >= 0:
                raise ValueError("Cash-flow outlays must retain their original negative sign")
            actual_cash = {"separatelyReportedPetroleumTurnaroundCash": turnarounds, "consolidatedOrdinaryInvestmentCash": gross}
        if year >= 2019:
            payable = []
            for i, table in enumerate(originals, 1):
                if any(row and re.fullmatch(r"Change in construction in progress included in accounts payable", STATEMENTS[
                        "row_label"](row), re.I) for row in table):
                    payable.append(statement_line(table, i, year, "Change in construction in progress included in accounts payable"))
            [change] = payable
            accrued = investment["allSegmentCapital"]["valueUsd"]
            if accrued - change["valueUsd"] != -actual_cash["consolidatedOrdinaryInvestmentCash"]["valueUsd"]:
                raise ValueError("Construction payables must reconcile the company capital budget table to the cash statement")
            actual_cash["constructionAccountsPayableChange"] = change
        annuals[filing["periodEnd"]] = {"originalFiling": filing, "originalHtmlSha256": documents[access]["htmlSha256"],
                                       "retroactiveTurnaroundAccounting": retrospective, "petroleumOperating": income,
                                       "petroleumOperatingBeforeTurnaroundRecast": as_filed,
                                       "petroleumCapitalBreakdown": investment, "cashFlowBridge": actual_cash}

    decision_rows = []
    for formation in formations:
        decision = formation["decisionAt"]
        cutoff = datetime.fromisoformat(decision.replace("Z", "+00:00"))
        [history] = [row for row in formation["histories"] if row["issuer"]["cik"] == CIK]
        periods = [item["filing"]["periodEnd"] for item in history["annuals"]]
        available = []
        for period in periods:
            row = annuals.get(period)
            if row:
                approvals = [row["originalFiling"]["acceptedAt"]]
                if row["retroactiveTurnaroundAccounting"]:
                    approvals.append(recast["acceptedAt"])
                if all(datetime.fromisoformat(value.replace("Z", "+00:00")) < cutoff for value in approvals):
                    available.append(period)
        decision_rows.append({"decisionAt": decision, "requiredFiscalPeriods": periods, "reviewedFiscalPeriods": available,
                              "sameTurnaroundAccountingBasis": len(available) == len(periods) and all(
                                  annuals[period]["cashFlowBridge"] is not None for period in available)})
    return {"schemaVersion": 1, "mode": "cyclical-cvr-petroleum-segment-and-turnaround-bridge",
            "dependencySha256": {STUDY: statements_sha, SOURCING: source_sha, **frozen_hashes},
            "policy": "Use petroleum-only operating and capital disclosure. Preserve each original actual-versus-budget "
                      "column and use the public recast only after it was available. Keep the turnaround cash outlay "
                      "separate from accrued maintenance capex because construction payable timing is consolidated.",
            "sources": {"turnaroundRecast": recast}, "annuals": annuals, "formations": decision_rows}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    result = replay()
    with args.output.open("x") as handle:
        json.dump(result, handle, indent=2)
        handle.write("\n")
