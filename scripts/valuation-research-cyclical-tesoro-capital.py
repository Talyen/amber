"""Reconcile Tesoro's historical capital categories, accrued spending and turnaround outflows."""

import argparse
from datetime import datetime
from decimal import Decimal
import json
from pathlib import Path
import re
import runpy


HERE = Path(__file__).resolve()
SCREEN = runpy.run_path(str(HERE.with_name("valuation-research-cyclical-sustaining-history.py")))
STATEMENTS = SCREEN["STATEMENTS"]
STUDY = SCREEN["STATEMENT_RECEIPT"]
CIK = "0000050104"
YEARS = range(2009, 2015)
CATEGORIES = {
    "regulatory": "Regulatory", "sustaining": "Sustaining", "incomeImprovement": "Income Improvement",
}
TURNAROUNDS = (
    r"(?:During {year}, we spent \$([\d,]+) million for refinery turnarounds and catalysts?[,]?"
    r"|We spent \$([\d,]+) million for refinery turnarounds(?:, catalysts and other deferred expenditures)? during {year})"
)
LIABILITY = r"Capital expenditures included in accounts payable(?: and accrued liabilities)?(?: at end of (?:year|period))?"


def tagged_rows(table, pattern):
    return STATEMENTS["matching_rows"](table, re.compile(pattern, re.I))


def capital_shares(tables, period_end):
    results = []
    for ordinal, table in enumerate(tables, 1):
        fields = {key: tagged_rows(table, label) for key, label in CATEGORIES.items()}
        if any(len(matches) != 1 for matches in fields.values()):
            continue
        selected = {}
        for field, [(index, row)] in fields.items():
            actual = [value for kind, value in SCREEN["percent_of_capital_readings"](table, ordinal, index, row, period_end)
                      if kind == "classifiedCapitalTable"]
            if len(actual) != 1:
                break
            selected[field] = actual[0]
        if set(selected) == CATEGORIES.keys():
            results.append(selected)
    [percentages] = results
    if sum(Decimal(value["printedAmount"].removesuffix("%")) for value in percentages.values()) != 100:
        raise ValueError("Tesoro's original category shares must close to the displayed 100 percent")
    return percentages


def value_at(table, ordinal, index, row, period_end):
    columns = STATEMENTS["dated_columns"](table, index, period_end)
    if len(columns) != 1:
        raise ValueError(f"Tesoro needs one filed annual column for {period_end} in table {ordinal}")
    left, right, scale = columns[0]
    value = STATEMENTS["original_value"](row, left, right, aligned=True)
    if value is None or value[0] != int(value[0]) or scale not in (None, 1000000):
        raise ValueError(f"Tesoro amount does not match printed USD millions at table {ordinal}, row {index + 1}")
    return {"millions": int(value[0]), "printed": value[2], "table": ordinal,
            "row": index + 1, "column": value[1] + 1, "label": row[0][2]}


def consolidated_cash(tables, period_end, financials):
    cash_matches = []
    liabilities = []
    prior = f"{int(period_end[:4]) - 1}-12-31"
    for n, table in enumerate(tables, 1):
        operating = tagged_rows(table, r"Net cash from operating activities")
        capex = tagged_rows(table, "Capital expenditures")
        investing = tagged_rows(table, r"cash flows from(?: \(used in\))? investing activities")
        if len(operating) == len(capex) == len(investing) == 1:
            ((op_at, op),), ((cap_at, capital),), ((invest_at, _),) = operating, capex, investing
            if op_at < invest_at < cap_at and STATEMENTS["dated_columns"](table, op_at, period_end):
                cash_matches.append({"operating": value_at(table, n, op_at, op, period_end),
                                     "investingCapital": value_at(table, n, cap_at, capital, period_end)})
        lines = tagged_rows(table, LIABILITY)
        if len(lines) == 1 and STATEMENTS["dated_columns"](table, lines[0][0], period_end):
            [(i, row)] = lines
            liabilities.append({date: value_at(table, n, i, row, date) for date in (period_end, prior)})
    [cash] = cash_matches
    [balances] = liabilities
    amounts = {fact["value"] for fact in financials["operatingCashFlow"] if fact["unit"] == "USD"}
    if amounts and cash["operating"]["millions"] * 1000000 not in amounts:
        raise ValueError("Consolidated cash statement differs from tagged operating cash flow")
    if cash["investingCapital"]["millions"] >= 0:
        raise ValueError("Tesoro capital expenditures must retain the original investing outflow sign")
    opening, closing = balances[prior]["millions"], balances[period_end]["millions"]
    return {**cash, "accruedCapital": balances, "taggedOperatingCashCorroborated": bool(amounts),
            "cashPlusChangeInAccruedCapitalMillions": -cash["investingCapital"]["millions"] + closing - opening}


def disclosed_narrative(blocks, year):
    group = (r"Our capital (?:spending|expenditures)"
             r"(?:, excluding discontinued operations of the Hawaii Business,)? during "
             rf"{year} (?:was|were) \$([\d,]+) million(?:, including \$([\d,]+) million of TLLP capital spending)?")
    sources = [(i, match) for i, block in enumerate(blocks, 1) if (match := re.search(group, block, re.I))]
    [(index, disclosure)] = sources
    scope_block = next((i for i in range(index, index + 6) if re.search(
        r"actual capital expenditure amounts, excluding TLLP capital spending", blocks[i - 1], re.I)), None)
    group_total = int(disclosure[1].replace(",", ""))
    if bool(scope_block) != bool(disclosure[2]):
        raise ValueError("Tesoro percentage scope must explicitly corroborate any deduction for the logistics partnership")
    excluded_tllp = int(disclosure[2].replace(",", "")) if scope_block else 0
    matches = [(i, match) for i, block in enumerate(blocks, 1)
               if (match := re.search(TURNAROUNDS.format(year=year), block, re.I))]
    [(turnaround_block, turnaround)] = matches
    spent = int((turnaround[1] or turnaround[2]).replace(",", ""))
    return {
        "reportedCapitalMillions": group_total, "reportedCapitalBlock": index,
        "excludesHawaiiDiscontinuedOperations": bool(re.search("excluding discontinued operations", disclosure[0], re.I)),
        "excludedTesoroLogisticsCapitalMillions": excluded_tllp, "exclusionBlock": scope_block,
        "percentageDenominatorMillions": group_total - excluded_tllp,
        "reportedTurnaroundRelatedSpending": {
            "millions": spent, "textBlock": turnaround_block,
            "includesOtherDeferredExpenditures": "other deferred expenditures" in turnaround[0].lower(),
        },
    }


def rounding_ranges(narrative, percentages):
    denominator = narrative["percentageDenominatorMillions"]
    # The source prints dollar inputs in millions and shares in whole percentage points.
    half_million = Decimal("0.5")
    denominator_radius = 2 * half_million if narrative["excludedTesoroLogisticsCapitalMillions"] else half_million
    output = {}
    for field, reading in percentages.items():
        fraction = Decimal(reading["printedAmount"].removesuffix("%")) / 100
        half_point = Decimal("0.005")
        output[field] = {
            "impliedCapitalUsdMillions": format(denominator * fraction, ".2f"),
            "lowerDisplayRoundingRangeUsdMillions": format((denominator - denominator_radius) * (fraction - half_point), ".5f"),
            "upperDisplayRoundingRangeUsdMillions": format((denominator + denominator_radius) * (fraction + half_point), ".5f"),
        }
    return output


def replay():
    history, filings, targets, _, frozen = STATEMENTS["inputs"]()
    receipt, digest = STATEMENTS["load_receipt"](STUDY)
    if receipt["dependencySha256"] != frozen:
        raise ValueError("Tesoro original statements must agree with the registered histories")
    documents = STATEMENTS["read_archive"](receipt["documents"])
    annuals = {}
    for accession, target in sorted(targets.items(), key=lambda pair: pair[1]["periodEnd"]):
        if target["cik"] != CIK:
            continue
        end = target["periodEnd"]
        year = int(end[:4])
        if year not in YEARS:
            continue
        if not end.endswith("-12-31") or str(year) in annuals:
            raise ValueError("Expected one December 10-K originally filed for each Tesoro fiscal year")
        pin = documents[accession]
        raw = STATEMENTS["read_archive"](pin["html"], decode=False)
        if STATEMENTS["DIGEST"](raw) != pin["htmlSha256"]:
            raise ValueError("Tesoro original fiscal statement differs from the archive")
        tables = STATEMENTS["ALIGNED"]["aligned_tables"](type("Parser", (), STATEMENTS["TABLES"]), raw)
        narrative = disclosed_narrative(STATEMENTS["NOTES"]["BLOCKS"](raw), year)
        shares = capital_shares(tables, end)
        cash = consolidated_cash(tables, end, filings[accession]["financials"])
        gap = narrative["reportedCapitalMillions"] - cash["cashPlusChangeInAccruedCapitalMillions"]
        annuals[str(year)] = {
            "originalFiling": target, "originalHtmlSha256": pin["htmlSha256"], "reportedCapital": narrative,
            "capitalCategoryPercentages": shares, "capitalAmountsImpliedByDisplay": rounding_ranges(narrative, shares),
            "consolidatedCashAndAccrual": cash, "reportedSpendingLessConsolidatedCashAndAccrualMillions": gap,
        }
    if len(annuals) != len(YEARS):
        raise ValueError("The Tesoro original filing bridge requires six fiscal years")
    coverage = []
    for formation in history:
        for row in formation["histories"]:
            if row["issuer"]["cik"] != CIK:
                continue
            available = []
            for item in row["annuals"]:
                claim = annuals.get(item["filing"]["periodEnd"][:4])
                if claim and claim["originalFiling"]["accession"] == item["filing"]["accession"]:
                    accepted = datetime.fromisoformat(claim["originalFiling"]["acceptedAt"].replace("Z", "+00:00"))
                    decision = datetime.fromisoformat(formation["decisionAt"].replace("Z", "+00:00"))
                    if accepted < decision:
                        available.append(item["filing"]["periodEnd"][:4])
            scopes = {(bool(annuals[year]["reportedCapital"]["excludedTesoroLogisticsCapitalMillions"]),
                       annuals[year]["reportedCapital"]["excludesHawaiiDiscontinuedOperations"]) for year in available}
            coverage.append({"decisionAt": formation["decisionAt"], "availableCapitalYears": available,
                             "fiveFiledCapitalPercentages": row["consecutive"] and len(available) == 5,
                             "distinctReportedCapitalScopes": len(scopes)})
    return {
        "schemaVersion": 1, "mode": "cyclical-tesoro-original-capital-and-turnaround-bridge",
        "dependencySha256": {STUDY: digest, **frozen},
        "percentReaderSha256": STATEMENTS["DIGEST"](Path(SCREEN["HERE"]).read_bytes()),
        "scope": "Maintain the filed period and the actual column. Regulatory spending and income improvements have distinct "
                 "reported shares. Operating cash includes broader deferred-charge movements. The filed turnaround-related amounts "
                 "stay separate from ordinary capital, and 2014 mixes catalysts and other deferred costs. The group capital "
                 "classification has a change in scope starting in 2013 and leaves refining-only sustaining investments unresolved.",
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
