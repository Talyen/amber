"""Reconcile original refinery turnaround disclosures on their filed cash or expense basis."""

import argparse
import calendar
from datetime import datetime
from decimal import Decimal
import json
from pathlib import Path
import re
import runpy


STATEMENTS = runpy.run_path(str(Path(__file__).with_name("valuation-research-cyclical-statements.py")))
STATEMENT_RECEIPT = "cyclical-statement-review-receipt"
ISSUERS = {"0000048039": "HFC", "0001510295": "MPC", "0001534504": "PBF", "0001534701": "PSX"}
YEARS = tuple(range(2015, 2021))
OPERATING_TOTAL = re.compile(
    r"net cash (?:provided by|used in|\(used in\) provided by|provided by \(used in\)) "
    r"(?:operating activities|operations)", re.I,
)
INVESTING_HEADING = re.compile(r"cash flows? from investing activities", re.I)
INVESTING_TOTAL = re.compile(
    r"net cash (?:used in|used for|provided by|\(used in\) provided by|provided by \(used in\)) investing activities", re.I,
)
HFC_PPE = re.compile(r"additions to properties, plants and equipment", re.I)
HFC_HEP = re.compile(r"additions to properties, plants and equipment [–-] HEP", re.I)
PBF_PPE = re.compile(r"expenditures for property, plant and equipment", re.I)
TURNAROUNDS = {
    "HFC": re.compile(r"turnaround expenditures", re.I),
    "PBF": re.compile(r"expenditures for deferred turnaround costs", re.I),
}
EXPENSE_POLICY = {
    "MPC": re.compile(r"Costs for planned turnaround(?: and other major maintenance|, major maintenance and engineered project)"
                      r" activities are expensed in the period incurred\.", re.I),
    "PSX": re.compile(r"Major refinery maintenance turnarounds are expensed as incurred\.", re.I),
}
PBF_OTHER_ASSETS = "Expenditures for other assets"
PBF_SEGMENT_INCOME = re.compile(r"income \(loss\) from operations(?: \(1\))?", re.I)
PBF_ACQUISITIONS = {
    2015: {"Acquisition of Chalmette Refining, net of cash acquired": ("Refining", "Chalmette refinery")},
    2016: {
        "Acquisition of Torrance refinery and related logistics assets": ("Refining", "Torrance refinery"),
        "Acquisition of Chalmette Refining, net of cash acquired": ("Refining", "Chalmette refinery"),
        "Expenditure for PBFX Plains Asset Purchase": ("Logistics", "PBFX Plains Asset Purchase"),
    },
    2017: {"Acquisition of Toledo Products Terminal by PBFX": ("Logistics", "Toledo Products Terminal")},
    2018: {
        "Acquisition of Knoxville Terminal by PBFX": ("Logistics", "Knoxville Terminals"),
        "Acquisition of East Coast Storage Assets by PBFX": ("Logistics", "East Coast Storage Assets"),
    },
    2019: {},
    2020: {"Acquisition of Martinez refinery": ("Refining", "Martinez refinery")},
}
RATE = re.compile(r"refining planned turnaround costs per barrel", re.I)
THROUGHPUT = re.compile(r"(?:total refinery throughputs|net refinery throughput) \(mbpd\)", re.I)


def amount(row, column):
    return STATEMENTS["original_value"](row, *column[:2], aligned=True)


def trace(candidate, anchor, ordinal, index, row):
    return STATEMENTS["amount_trace"](candidate, anchor, ordinal, index, row[0][2])


def only_row(table, pattern):
    [entry] = STATEMENTS["matching_rows"](table, pattern)
    return entry


def read_cash_table(table, ordinal, filing, financials, ticker):
    turnaround = STATEMENTS["matching_rows"](table, TURNAROUNDS[ticker])
    if len(turnaround) != 1:
        return
    if not all(len(STATEMENTS["matching_rows"](table, pattern)) == 1 for pattern in
               (OPERATING_TOTAL, INVESTING_HEADING, INVESTING_TOTAL)):
        return
    turn_at, turn = turnaround[0]
    cfo_at, cfo = only_row(table, OPERATING_TOTAL)
    investing_at, _ = only_row(table, INVESTING_HEADING)
    total_at, total = only_row(table, INVESTING_TOTAL)
    if not cfo_at < investing_at < total_at:
        return
    if not (turn_at < cfo_at if ticker == "HFC" else investing_at < turn_at < total_at):
        return

    [column] = STATEMENTS["dated_columns"](table, min(turn_at, cfo_at), filing["periodEnd"])
    operating = amount(cfo, column)
    if operating is None:
        return
    anchor = STATEMENTS["exact_anchor"](operating[0], column[2], financials["operatingCashFlow"])
    if anchor is None or anchor[0] != "USD":
        return

    patterns = {"propertyPlantAndEquipment": HFC_PPE, "hollyEnergyPartnersProperty": HFC_HEP}
    if ticker == "PBF":
        patterns = {"propertyPlantAndEquipment": PBF_PPE}
    investments = {}
    for name, pattern in patterns.items():
        index, row = only_row(table, pattern)
        expenditure = amount(row, column)
        if not investing_at < index < total_at or expenditure is None or expenditure[0] > 0:
            raise ValueError(f"{ticker} PP&E cash must be a signed investing outflow")
        investments[name] = trace(expenditure, anchor, ordinal, index, row)
    turn_cost = amount(turn, column)
    if turn_cost is None or turn_cost[0] > 0:
        raise ValueError(f"{ticker} turnaround cash must be a signed outflow")

    total_investing = amount(total, column)
    components = [(index, row, value) for index, row in enumerate(table[investing_at + 1:total_at], investing_at + 1)
                  if row and (value := amount(row, column)) is not None]
    if total_investing is None or not components:
        raise ValueError(f"{ticker} must have an original investing subtotal and components")
    entered = [value[0] for _, _, value in components]
    rounding = sum(Decimal(5).scaleb(value.as_tuple().exponent - 1) for value in [*entered, total_investing[0]])
    if abs(sum(entered) - total_investing[0]) > rounding:
        raise ValueError(f"{ticker} investing components must close at the filed precision")

    ppe_outflow = -sum(value["value"] for value in investments.values())
    turn_outflow = -int(turn_cost[0] * anchor[3])
    reported_cfo = int(operating[0] * anchor[3])
    turn_in_operating = ticker == "HFC"
    comparable_cfo = reported_cfo + (turn_outflow if turn_in_operating else 0)
    separately_identified = ppe_outflow + turn_outflow
    direct_check = reported_cfo - ppe_outflow - (0 if turn_in_operating else turn_outflow)
    if comparable_cfo - separately_identified != direct_check:
        raise ValueError("Analytical reclassification must preserve cash")
    return {
        "reportedOperatingCashFlow": trace(operating, anchor, ordinal, cfo_at, cfo),
        "reportedInvestingCashFlow": trace(total_investing, anchor, ordinal, total_at, total),
        "filedInvestingComponents": [trace(value, anchor, ordinal, index, row) for index, row, value in components],
        "turnaroundCash": trace(turn_cost, anchor, ordinal, turn_at, turn),
        "filedTurnaroundCashSection": "operating" if turn_in_operating else "investing",
        "filedPropertyCash": investments,
        "grossPropertyCashOutflowUsd": ppe_outflow,
        "operatingCashBeforeIdentifiedTurnaroundsUsd": comparable_cfo,
        "identifiedPropertyAndTurnaroundOutflowUsd": separately_identified,
        "cashAfterIdentifiedPropertyAndTurnaroundsUsd": direct_check,
    }


def matching_cash(tables, filing, financials, ticker):
    results = [bridge for ordinal, table in enumerate(tables, 1)
               if (bridge := read_cash_table(table, ordinal, filing, financials, ticker)) is not None]
    if len(results) != 1:
        raise ValueError(f"{ticker} {filing['periodEnd']} needs one tagged parent cash statement, found {len(results)}")
    return results[0]


def pbf_capital_scope(tables, raw, filing, financials, cash):
    year = int(filing["periodEnd"][:4])
    reported_cash = cash["reportedOperatingCashFlow"]
    scale = reported_cash["scale"]
    findings = []
    for ordinal, table in enumerate(tables, 1):
        for at, row in enumerate(table[:8]):
            headings = {entry[2]: entry for entry in row}
            if not {"Refining", "Logistics", "Consolidated Total"} <= headings.keys():
                continue
            if not any(re.search(rf"December 31,? {year}\b", label, re.I)
                       for heading_row in table[:at + 2] for _, _, label in heading_row):
                continue
            income_rows = STATEMENTS["matching_rows"](table, PBF_SEGMENT_INCOME)
            if len(income_rows) != 1:
                continue
            op_at, op = income_rows[0]
            parent_income = amount(op, headings["Consolidated Total"])
            if not parent_income:
                continue
            anchor = STATEMENTS["exact_anchor"](parent_income[0], scale, financials["operatingIncome"])
            if not anchor or anchor[:2] != (reported_cash["unit"], reported_cash["start"]):
                continue
            parent, refining, logistics = (headings[label] for label in ("Consolidated Total", "Refining", "Logistics"))
            revenue_at, revenue = only_row(table, STATEMENTS["REVENUE"])
            capital_at, capital = only_row(table, re.compile(r"capital expenditures", re.I))
            findings.append({
                "refiningRevenue": trace(amount(revenue, refining), anchor, ordinal, revenue_at, revenue),
                "refiningOperatingIncome": trace(amount(op, refining), anchor, ordinal, op_at, op),
                "parentOperatingIncome": trace(parent_income, anchor, ordinal, op_at, op),
                "refiningCapital": trace(amount(capital, refining), anchor, ordinal, capital_at, capital),
                "logisticsCapital": trace(amount(capital, logistics), anchor, ordinal, capital_at, capital),
                "consolidatedCapital": trace(amount(capital, parent), anchor, ordinal, capital_at, capital),
            })
    if len(findings) != 1:
        raise ValueError(f"PBF {year} requires one parent segment table, found {len(findings)}")
    [scope] = findings
    [other] = [value for value in cash["filedInvestingComponents"] if value["label"] == PBF_OTHER_ASSETS]
    registered = PBF_ACQUISITIONS[year]
    cash_acquisitions = {value["label"]: value for value in cash["filedInvestingComponents"]
                         if value["value"] and re.search(r"\bacquisition\b|\basset purchase\b", value["label"], re.I)}
    if registered.keys() != cash_acquisitions.keys():
        raise ValueError(f"PBF {year} acquisition payments must have an explicit filed segment mapping")

    notes = STATEMENTS["NOTES"]["BLOCKS"](raw)
    acquisition_cash = {"Refining": 0, "Logistics": 0}
    classifications = []
    for label, (segment, asset) in registered.items():
        payment = cash_acquisitions[label]
        shown = Decimal(-payment["value"]) / scale
        display = format(shown, ",.1f" if scale == 1_000_000 else ",.0f")
        segment_label = "Logistics?" if segment == "Logistics" else segment
        note = next((index for index, line in enumerate(notes, 1)
                     if re.search(rf"The {segment_label} segment includes", line, re.I)
                     and f"${display}" in line and asset.lower() in line.lower()), None)
        if note is None:
            raise ValueError(f"PBF {year} lacks a segment note corroborating {asset} and its cash amount")
        acquisition_cash[segment] -= payment["value"]
        classifications.append({"segment": segment, "asset": asset, "cash": payment, "filingTextBlock": note})

    consolidated_nonacquisition = cash["identifiedPropertyAndTurnaroundOutflowUsd"] - other["value"]
    if (other["value"] > 0 or scope["consolidatedCapital"]["value"]
            != consolidated_nonacquisition + sum(acquisition_cash.values())):
        raise ValueError(f"PBF {year} original consolidated cash and segment capital differ")
    refining_capital = scope["refiningCapital"]["value"] - acquisition_cash["Refining"]
    if year == 2020:
        annual_actual = "Total refining capital expenditures for the year ended December 31, 2020 totaled"
        shown = f"${Decimal(refining_capital) / scale:,.1f} million"
        if not any(f"{annual_actual} {shown}" in line for line in notes):
            raise ValueError("PBF FY2020 refining capital excluding acquisitions must tie to the annual MD&A actual")
    margin = Decimal(scope["refiningOperatingIncome"]["value"]) * 100 / scope["refiningRevenue"]["value"]
    return {
        **scope, "refiningOperatingMarginPct": format(margin, ".4f"), "cashOtherAssets": other,
        "cashAcquisitionClassification": classifications,
        "refiningCapitalExcludingIdentifiedAcquisitionsUsd": refining_capital,
        "logisticsCapitalExcludingIdentifiedAcquisitionsUsd": scope["logisticsCapital"]["value"] - acquisition_cash["Logistics"],
        "consolidatedCapitalExcludingIdentifiedAcquisitionsUsd": consolidated_nonacquisition,
    }


def filed_expense(tables, filing):
    results = {}
    [(ordinal, table)] = [(ordinal, table) for ordinal, table in enumerate(tables, 1)
                         if STATEMENTS["matching_rows"](table, RATE)]
    flow_at, flow = only_row(table, THROUGHPUT)
    cost_at, cost = only_row(table, RATE)
    [header] = [row for row in table[:flow_at] if row and row[0][2] == "Refining & Marketing Operating Statistics"]
    for column in header[1:]:
        if not re.fullmatch(r"20\d\d", column[2]):
            continue
        year = int(column[2])
        [kbpd, flow_col, flow_print] = amount(flow, column)
        [rate, rate_col, rate_print] = amount(cost, column)
        if kbpd <= 0 or kbpd != int(kbpd) or rate <= 0 or rate.as_tuple().exponent != -2:
            raise ValueError("Marathon throughput and expense rate need the displayed 1 mbpd and USD cent precision")
        barrels_per_thousand_per_year = 1000 * (365 + calendar.isleap(year))
        results[str(year)] = {
            "originalFiling": filing, "table": ordinal,
            "dailyThroughputThousandsOfBarrels": {"row": flow_at + 1, "column": flow_col + 1, "printed": flow_print},
            "expenseUsdPerBarrel": {"row": cost_at + 1, "column": rate_col + 1, "printed": rate_print},
            "impliedExpenseUsd": int(kbpd * rate * barrels_per_thousand_per_year),
            "lowerRoundingBoundUsd": format((kbpd - Decimal("0.5")) * (rate - Decimal("0.005"))
                                            * barrels_per_thousand_per_year, ".2f"),
            "upperRoundingBoundUsd": format((kbpd + Decimal("0.5")) * (rate + Decimal("0.005"))
                                            * barrels_per_thousand_per_year, ".2f"),
        }
    if set(results) != {str(int(filing["periodEnd"][:4]) - offset) for offset in range(3)}:
        raise ValueError("Marathon expense comparison needs the three labeled annual columns")
    return results


def hfc_comparative(tables, first, later, bridge):
    ordinal = bridge["reportedOperatingCashFlow"]["table"]
    table = tables[ordinal - 1]
    first_at = only_row(table, OPERATING_TOTAL)[0]
    [column] = STATEMENTS["dated_columns"](table, first_at, first["originalFiling"]["periodEnd"])
    anchor = ("USD", first["cashBridge"]["reportedOperatingCashFlow"]["start"], None,
              bridge["reportedOperatingCashFlow"]["scale"])
    parts = {}
    for field, pattern in (("propertyPlantAndEquipment", HFC_PPE), ("hollyEnergyPartnersProperty", HFC_HEP)):
        at, row = only_row(table, pattern)
        parts[field] = trace(amount(row, column), anchor, ordinal, at, row)
    consolidated = -sum(part["value"] for part in parts.values())
    first_parts = first["cashBridge"]["filedPropertyCash"]
    if (consolidated != first["cashBridge"]["grossPropertyCashOutflowUsd"]
            or all(parts[field]["value"] == first_parts[field]["value"] for field in parts)):
        raise ValueError("HollyFrontier FY2015 PP&E needs the verified comparative classification difference")
    return {"periodEnd": first["originalFiling"]["periodEnd"], "laterFiling": later,
            "filedPropertyCashInLaterComparative": parts, "consolidatedPropertyOutflowUsd": consolidated}


def available_at(filing, decision):
    return datetime.fromisoformat(filing["acceptedAt"].replace("Z", "+00:00")) < decision


def replay():
    statements, statements_sha = STATEMENTS["load_receipt"](STATEMENT_RECEIPT)
    histories, filings, targets, _, frozen_hashes = STATEMENTS["inputs"]()
    if statements["dependencySha256"] != frozen_hashes:
        raise ValueError("The original cash statements use a different filing freeze")
    documents = STATEMENTS["read_archive"](statements["documents"])

    annuals = {ticker: {} for ticker in ISSUERS.values()}
    expenses = {}
    comparative = None
    for access, target in sorted(targets.items(), key=lambda pair: (pair[1]["cik"], pair[1]["periodEnd"])):
        ticker = ISSUERS.get(target["cik"])
        period_end = target["periodEnd"]
        year = int(period_end[:4])
        if ticker is None or year not in YEARS:
            continue
        if period_end[5:] != "12-31" or str(year) in annuals[ticker]:
            raise ValueError(f"Expected one original December annual for {ticker} {year}")
        filing = filings[access]["filing"]
        pin = documents[access]
        raw = STATEMENTS["read_archive"](pin["html"], decode=False)
        if STATEMENTS["DIGEST"](raw) != pin["htmlSha256"]:
            raise ValueError(f"Archived refinery filing changed: {access}")
        row = {"originalFiling": filing, "originalHtmlSha256": pin["htmlSha256"]}
        annuals[ticker][str(year)] = row

        if ticker in TURNAROUNDS or ticker == "MPC" and year >= 2019:
            tables = STATEMENTS["ALIGNED"]["aligned_tables"](type("Parser", (), STATEMENTS["TABLES"]), raw)
        if ticker in TURNAROUNDS:
            row["cashBridge"] = matching_cash(tables, filing, filings[access]["financials"], ticker)
            if ticker == "PBF":
                row["pbfRefiningCapitalScope"] = pbf_capital_scope(tables, raw, filing, filings[access]["financials"],
                                                                  row["cashBridge"])
            if ticker == "HFC" and year == 2016:
                comparative = hfc_comparative(tables, annuals[ticker]["2015"], filing, row["cashBridge"])
        else:
            prose = " ".join(STATEMENTS["NOTES"]["BLOCKS"](raw))
            policy = EXPENSE_POLICY[ticker].search(prose)
            if not policy:
                raise ValueError(f"{ticker} {year} needs the original turnaround expense policy")
            row["turnaroundExpensingPolicyExcerpt"] = policy[0]
            if ticker == "MPC" and year >= 2019:
                for expense_year, expense in filed_expense(tables, filing).items():
                    expenses.setdefault(expense_year, []).append(expense)

    if comparative is None or any(set(years) != {str(year) for year in YEARS} for years in annuals.values()):
        raise ValueError("The late formation review needs all six first-filed years and the HollyFrontier comparative")
    for year, alternatives in expenses.items():
        if len({value["impliedExpenseUsd"] for value in alternatives}) != 1:
            raise ValueError(f"Marathon {year} displayed throughput and expense diverge across source filings")
    decisions = []
    for window in histories:
        decision_at = window["decisionAt"]
        decision = datetime.fromisoformat(decision_at.replace("Z", "+00:00"))
        for history in window["histories"]:
            ticker = ISSUERS.get(history["issuer"]["cik"])
            if ticker is None or decision.year < 2020:
                continue
            periods = [value["filing"] for value in history["annuals"]]
            selected_cash = []
            selected_expense = []
            for filing in periods:
                year = filing["periodEnd"][:4]
                entry = annuals[ticker].get(year)
                if entry and "cashBridge" in entry and entry["originalFiling"] == filing and available_at(filing, decision):
                    selected_cash.append(year)
                if ticker == "MPC" and any(available_at(item["originalFiling"], decision) for item in expenses.get(year, [])):
                    selected_expense.append(year)
            decisions.append({
                "decisionAt": decision_at, "ticker": ticker, "consecutiveOriginalAnnuals": history["consecutive"],
                "requiredPeriods": [filing["periodEnd"] for filing in periods],
                "filedCashBridgeYears": selected_cash, "rateImpliedExpenseYears": selected_expense,
                "fiveYearsOfIdentifiedPropertyAndTurnaroundCash": history["consecutive"] and len(selected_cash) == 5,
                "fiveYearsOfRefiningMarginsAndCapitalExcludingIdentifiedAcquisitions": (
                    ticker == "PBF" and history["consecutive"] and len(selected_cash) == 5
                ),
                "eligibleForPrimaryCyclicalComparison": False,
            })
    return {
        "schemaVersion": 1, "mode": "cyclical-refiner-turnaround-cash-and-expense-bridge",
        "dependencySha256": {STATEMENT_RECEIPT: statements_sha, **frozen_hashes},
        "cashScope": "Consolidated operating cash, property purchases, and specifically identified turnaround cash. "
                     "HollyFrontier includes the separate Holly Energy Partners property row. PBF excludes the separate "
                     "other-assets outflows from identified property and turnaround spending. Investing components and "
                     "display precision remain available in the original trace.",
        "expenseScope": "Marathon costs are implied by the filed daily throughput and expense rate, with both inputs "
                        "rounded. Phillips 66 documents direct expensing. These operating expense disclosures provide "
                        "neither a separate cash outflow nor actual sustaining capital.",
        "qualification": "The cash bridge leaves the sustaining and growth split of property purchases, comparable "
                         "refinery ownership and scope, and matched future outcomes unresolved.",
        "annuals": annuals, "hollyFrontier2015Comparative": comparative,
        "marathonImpliedTurnaroundExpense": dict(sorted(expenses.items())), "formations": decisions,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    result = replay()
    with args.output.open("x") as handle:
        json.dump(result, handle, indent=2)
        handle.write("\n")
