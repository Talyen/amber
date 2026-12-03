"""Recover CVR petroleum margins and classified investment at the early XOP formations."""

import argparse
from datetime import datetime
from decimal import Decimal
import json
from pathlib import Path
import re
import runpy


HERE = Path(__file__).resolve()
BRIDGE = runpy.run_path(str(HERE.with_name("valuation-research-cyclical-petroleum-bridge.py")))
STATEMENTS = BRIDGE["STATEMENTS"]
STUDY = BRIDGE["STUDY"]
CIK = BRIDGE["CIK"]
MILLIONS = 1000000
SOURCES = {
    2009: (81, 65, None),
    2010: (87, 60, 66),
    2011: (38, 22, 26),
    2012: (43, 24, 24),
    2013: (160, 114, 114),
    2014: (163, 118, 118),
}
CATEGORIES = ("Maintenance", "Growth")


def line(table, ordinal, pattern, column, low=0, high=None):
    choices = [(at, row) for at, row in STATEMENTS["matching_rows"](table, re.compile(pattern, re.I))
               if low <= at and (high is None or at < high)]
    [(at, row)] = choices
    return BRIDGE["cell"](pattern, row, column, ordinal, at)


def headline_operating(table, ordinal, year):
    header = BRIDGE["year_span"](table, year, 7)
    sale = line(table, ordinal, "Net sales", header)
    operating = line(table, ordinal, r"Operating (?:income(?: \(loss\))?|\(loss\) income)", header)
    if sale["valueUsd"] <= 0:
        raise ValueError("CVR petroleum revenue must be positive in the as-filed margin")
    margin = Decimal(operating["valueUsd"]) * 100 / sale["valueUsd"]
    return {"netSales": sale, "operatingIncome": operating, "operatingMarginPct": format(margin, ".4f")}


def turnaround_expense(table, ordinal, year, operating):
    [header] = [entry for row in table[:5] for entry in row if entry[2] == str(year)]
    label = r"(?:Petroleum )?Operating income"
    if line(table, ordinal, label, header)["valueUsd"] != operating["valueUsd"]:
        raise ValueError("The turnaround expense must belong to the verified petroleum operating result")
    return line(table, ordinal, "Major scheduled turnaround expenses", header)


def capital_breakdown(table, ordinal, year, prose):
    [year_column] = [entry for row in table[:7] for entry in row if entry[2] == f"{year} Actual"]
    inline_scale = any(text.lower() == "(in millions)" for row in table[:7] for _, _, text in row)
    if not inline_scale and not (year == 2009 and re.search(
            r"total actual capital expenditures for 2009 and planned capital expenditures for 2010 "
            r"by operating segment and major category \(in millions\)", prose, re.I)):
        raise ValueError("CVR historical capital must have its original USD millions caption")
    [(first, _)] = STATEMENTS["matching_rows"](table, re.compile(r"Petroleum business(?: \(the refining partnership\))?", re.I))
    [(stop, _)] = STATEMENTS["matching_rows"](table, re.compile(
        r"Nitrogen (?:fertilizer )?business(?: \(the (?:nitrogen fertilizer )?partnership\))?", re.I))
    subtotal = line(table, ordinal, r"Petroleum business total capital(?: excluding turnaround expenditures)?",
                    year_column, first + 1, stop)
    segment_total = subtotal["valueUsd"]
    if year == 2009:
        names = ("Environmental, safety and other", r"Ultra low sulfur gasoline \(Tier II\)", "Sustaining")
        components = {label: line(table, ordinal, label, year_column, first + 1, stop) for label in names}
        if sum(component["valueUsd"] for component in components.values()) != segment_total:
            raise ValueError("CVR FY2009 sustaining and environmental rows must tie to total petroleum investment")
        return {"components": components, "petroleumSubtotal": subtotal,
                "narrowSustainingUsd": components["Sustaining"]["valueUsd"],
                "narrowSustainingPlusExplicitTierIIRegulationUsd": (
                    components["Sustaining"]["valueUsd"] + components[names[1]]["valueUsd"]
                )}

    if year == 2010:
        components = [{"region": "Petroleum", **{label: line(table, ordinal, label, year_column, first + 1, stop)
                                                 for label in CATEGORIES}}]
    else:
        starts = [BRIDGE["row_after"](table[:stop], region, after=first)[0] for region in BRIDGE["REGION_NAMES"]]
        components = []
        for region, start, end in zip(BRIDGE["REGION_NAMES"], starts, starts[1:] + [stop]):
            entry = {label: line(table, ordinal, label, year_column, start + 1, end) for label in CATEGORIES}
            checked = line(table, ordinal, region + r" total capital(?: excluding turnaround expenditures)?",
                           year_column, start + 1, end)
            if sum(value["valueUsd"] for value in entry.values()) != checked["valueUsd"]:
                raise ValueError(f"CVR's historical {region} capital categories do not close to the filed subtotal")
            components.append({"region": region, **entry, "filedSubtotal": checked})
    totals = {label: sum(item[label]["valueUsd"] for item in components) for label in CATEGORIES}
    if sum(totals.values()) != segment_total:
        raise ValueError("CVR historical capital categories must match the petroleum subtotal")
    return {"components": components, "petroleumSubtotal": subtotal,
            "maintenanceUsd": totals["Maintenance"], "growthUsd": totals["Growth"]}


def replay():
    statement, digest = STATEMENTS["load_receipt"](STUDY)
    formations, _, targets, _, frozen = STATEMENTS["inputs"]()
    if statement["dependencySha256"] != frozen:
        raise ValueError("CVR early capital evidence must agree with the registered annual filing freeze")
    documents = STATEMENTS["read_archive"](statement["documents"])
    annuals = {}
    for accession, target in sorted(targets.items(), key=lambda pair: pair[1]["periodEnd"]):
        year = int(target["periodEnd"][:4])
        if target["cik"] != CIK or year not in SOURCES:
            continue
        pin = documents[accession]
        raw = STATEMENTS["read_archive"](pin["html"], decode=False)
        if pin["htmlSha256"] != STATEMENTS["DIGEST"](raw) or target["periodEnd"] != f"{year}-12-31" or year in annuals:
            raise ValueError("The early CVR original must match its registered bytes and annual period")
        tables = STATEMENTS["ALIGNED"]["aligned_tables"](type("Parser", (), STATEMENTS["TABLES"]), raw)
        capex_at, operating_at, turnaround_at = SOURCES[year]
        operating = headline_operating(tables[operating_at - 1], operating_at, year)
        prose = " ".join(STATEMENTS["NOTES"]["BLOCKS"](raw))
        if year >= 2010 and not re.search(r"Major scheduled turnaround expenses are expensed when incurred", prose, re.I):
            raise ValueError("The early petroleum financial results must retain the direct-expensing accounting policy")
        if year == 2011 and not re.search(r"(?:as of|on) December 15, 2011.{0,65}?Wynnewood", prose, re.I):
            raise ValueError("The FY2011 petroleum scope must preserve the December Wynnewood acquisition")
        expense = turnaround_expense(tables[turnaround_at - 1], turnaround_at, year, operating["operatingIncome"]) if turnaround_at else None
        annuals[year] = {"originalFiling": target, "originalHtmlSha256": pin["htmlSha256"], "petroleumOperating": operating,
                         "petroleumCapital": capital_breakdown(tables[capex_at - 1], capex_at, year, prose),
                         "filedAsCurrentYearTurnaroundExpense": expense,
                         "refineryOwnershipScope": ("Coffeyville" if year < 2011 else
                                                   "Coffeyville and partial year Wynnewood" if year == 2011
                                                   else "Coffeyville and Wynnewood")}
        if year == 2010:
            comparative = turnaround_expense(tables[turnaround_at - 1], turnaround_at, 2009,
                                             annuals[2009]["petroleumOperating"]["operatingIncome"])
            annuals[2009]["subsequentOriginalComparativeTurnaroundExpense"] = {"sourceFiling": target, "value": comparative}
    if annuals.keys() != SOURCES.keys():
        raise ValueError("The CVR early bridge needs all six original fiscal periods")

    coverage = []
    for formation in formations:
        decision_at = formation["decisionAt"]
        if not decision_at.startswith(("2014-", "2015-")):
            continue
        [row] = [row for row in formation["histories"] if row["issuer"]["cik"] == CIK]
        decision = datetime.fromisoformat(decision_at.replace("Z", "+00:00"))
        years = [int(item["filing"]["periodEnd"][:4]) for item in row["annuals"]]
        for year, item in zip(years, row["annuals"]):
            original = annuals[year]["originalFiling"]
            if original["accession"] != item["filing"]["accession"] or datetime.fromisoformat(
                    original["acceptedAt"].replace("Z", "+00:00")) >= decision:
                raise ValueError("The early CVR decision must retain the same public original annuals")
        if 2009 in years:
            recast = annuals[2009]["subsequentOriginalComparativeTurnaroundExpense"]["sourceFiling"]
            if datetime.fromisoformat(recast["acceptedAt"].replace("Z", "+00:00")) >= decision:
                raise ValueError("The 2009 turnaround comparison must use its actual public date")
        coverage.append({
            "decisionAt": decision_at, "availableFiscalYears": years,
            "sameRefineryOwnershipScope": len({annuals[year]["refineryOwnershipScope"] for year in years}) == 1,
            "sameReportedMaintenanceCategories": 2009 not in years,
        })
    return {
        "schemaVersion": 1, "mode": "cyclical-cvr-early-petroleum-and-turnaround-expense",
        "dependencySha256": {STUDY: digest, **frozen},
        "scope": "Original petroleum segment revenue and operating income retain each filing's business perimeter. "
                 "Preserve the separate FY2009 regulatory categories and the purchase of Wynnewood in December 2011. "
                 "Turnaround amounts are as-filed expense disclosures. Later direct-expensing-to-deferral recasts are outside these formations.",
        "annuals": annuals, "formations": coverage,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    result = replay()
    with args.output.open("x") as output:
        json.dump(result, output, indent=2)
        output.write("\n")
