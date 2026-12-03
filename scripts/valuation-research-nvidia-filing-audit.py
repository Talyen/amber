"""Reconcile Nvidia's provisional quarter and recompute its trailing-sales hurdle."""

import argparse
from datetime import datetime
import json
import math
from pathlib import Path
import runpy

from lxml import html

HERE = Path(__file__).resolve().parent
DECISION = runpy.run_path(str(HERE / "valuation-research-company-decision.py"))
READ, HASH, RESEARCH = (DECISION[key] for key in ("READ", "HASH", "RESEARCH"))
REGISTER = RESEARCH / "fair-value-nvidia-filing-audit-registration.json"
MILLION = 1_000_000
INCOME = {"Revenue": "revenue", "Operating income": "operatingIncome", "Net income": "netIncome"}
CASH = {
    "Net cash provided by operating activities": "operatingCash",
    "Purchases related to property and equipment and intangible assets": "capitalPurchases",
    "Stock-based compensation expense": "stockCompensation",
}


def checked(path, digest):
    content = path.read_bytes()
    assert HASH(content) == digest, path.name
    return content


def statement_rows(tables, labels, header):
    table, = [t for t in tables if {header, *labels} <= {item[0] for item in t}]
    rows = {label: DECISION["money"](next(row for row in table if row[0] == label)) for label in labels}
    assert all(len(values) == len(next(iter(rows.values()))) for values in rows.values())
    return table, rows


def statement(data, period_labels):
    tables = list(DECISION["rows_in"](html.fromstring(data)))
    income, income_values = statement_rows(tables, INCOME, "Weighted average shares used in per share computation:")
    cash, cash_values = statement_rows(tables, CASH, "Cash flows from operating activities:")
    width = len(period_labels)
    assert any(row[-width:] == period_labels for row in income[:8]) and period_labels in cash[:8], period_labels
    assert all(len(values) == width for values in cash_values.values())
    lines = {INCOME[label]: values[-width:] for label, values in income_values.items()}
    lines |= {CASH[label]: values for label, values in cash_values.items()}
    return {key: [int(value) for value in values] for key, values in lines.items()}


def quarter(data, dates, days):
    current, prior = dates
    periods, ytd, shares, income, balance = DECISION["release_tables"](
        data, {"periodEnd": current, "priorPeriodEnd": prior, "periodDays": days})
    tables = list(DECISION["rows_in"](html.fromstring(data)))
    labels = [datetime.fromisoformat(date).strftime("%B %d").replace(" 0", " ") + "," for date in dates]
    amounts = {}
    for fields, header in ((INCOME, "Weighted average shares used in per share computation:"),
                           (CASH, "Cash flows from operating activities:")):
        table, values = statement_rows(tables, fields, header)
        assert labels * 2 in table[:8]
        assert [date[:4] for date in dates] * 2 in table[:8]
        assert all(len(vector) == 4 for vector in values.values())
        amounts.update({fields[label]: [int(value) for value in vector] for label, vector in values.items()})
    return amounts, periods, ytd, shares, income, balance


def audit(folder):
    rules = READ(REGISTER)
    sources = rules["sources"]
    raw = {name: checked(folder / name, spec["sha256"]) for name, spec in sources.items()}
    book = json.loads(checked(RESEARCH / rules["snapshot"], rules["snapshotSha256"]))
    issuer, = [row for row in book["companies"]
               if row["issuerId"] == rules["issuerId"] and row["ticker"] == rules["ticker"]]
    assert issuer["sourceTier"] == "provisional-earnings-release"
    decision = datetime.fromisoformat(book["sources"]["screenRegistration"]["cutoffUtc"])
    catalog_checked = datetime.fromisoformat(rules["catalogCheckedAtUtc"])
    catalog = json.loads(raw["submissions.json"])
    assert str(catalog["cik"]).zfill(10) == rules["issuerId"]
    recent = catalog["filings"]["recent"]
    filings = {}
    for name, source in sources.items():
        if "accession" not in source:
            continue
        i = recent["accessionNumber"].index(source["accession"])
        accepted = datetime.fromisoformat(recent["acceptanceDateTime"][i])
        assert (recent["form"][i], recent["reportDate"][i]) == (source["form"], source["reportDate"])
        assert accepted < decision <= catalog_checked
        filings[name] = {"accession": source["accession"], "form": source["form"], "acceptedAt": accepted.isoformat()}
    original = issuer["filing"]
    assert all(original[key] == value for key, value in filings["q3-release.htm"].items())
    assert original["periodEnd"] == rules["latestQuarterEnds"][0]
    period_available = any(form in {"10-Q", "10-Q/A"} and report_date == original["periodEnd"]
                           and datetime.fromisoformat(accepted) <= catalog_checked
                           for form, report_date, accepted in zip(recent["form"], recent["reportDate"],
                                                                 recent["acceptanceDateTime"], strict=True))
    quarter_data = quarter(raw["q3-release.htm"], rules["latestQuarterEnds"], rules["quarterDays"])
    assert quarter_data == quarter(raw["q3-supplement.htm"], rules["latestQuarterEnds"], rules["quarterDays"])
    amounts, periods, _, shares, _, _ = quarter_data
    assert math.isclose(issuer["marketCapitalizationProxy"], issuer["formationPrice"] * shares[0], rel_tol=1e-12)
    assert math.isclose(issuer["annualizedRevenueBase"], periods["current"]["revenue"] * 365.2425 / rules["quarterDays"])
    six = statement(raw["q2-10q.htm"], sources["q2-10q.htm"]["periodLabels"])
    year = statement(raw["fy26-10k.htm"], sources["fy26-10k.htm"]["periodLabels"])
    difference = {key: [values[2 + i] - values[i] - six[key][i] for i in (0, 1)] for key, values in amounts.items()}
    assert all(abs(x) <= rules["maximumBridgeDifferenceMillions"] for pair in difference.values() for x in pair)
    trailing = {key: year[key][0] + values[2] - values[3] for key, values in amounts.items()}
    cash_after_purchases_and_sbc = trailing["operatingCash"] + trailing["capitalPurchases"] - trailing["stockCompensation"]
    horizon = issuer["horizons"]["5"]["underwriting"]["fiveYearGrowthCompressedExit"]
    terminal = horizon["requiredTerminalRevenueAtNormalizedMargin"]
    growth = (terminal / (trailing["revenue"] * MILLION)) ** (1 / 5) - 1
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "snapshot": book["formation"],
            "catalogCheckedAtUtc": rules["catalogCheckedAtUtc"],
            "quarterForm10QAvailable": period_available, "sourceFilings": filings,
            "statementUnits": "USD millions except diluted shares in individual shares",
            "sixMonthPlusQuarterToNineMonthDifference": difference,
            "quarter": {key: values[0] for key, values in amounts.items()} | {"dilutedShares": shares[0]},
            "actualTrailingYear": trailing | {"operatingCashAfterCapitalPurchasesAndStockCompensation": cash_after_purchases_and_sbc,
                                               "operatingMargin": trailing["operatingIncome"] / trailing["revenue"]},
            "hurdle": {"snapshotPriceUsd": issuer["formationPrice"],
                       "existingTerminalSalesUsd": terminal,
                       "sameCompressedOperatingMultiple": horizon["operatingEarningsMultiple"],
                       "existingQuarterAnnualizedSalesBaseUsd": issuer["annualizedRevenueBase"],
                       "existingRequiredSalesCagr": horizon["requiredAnnualRevenueGrowthAtNormalizedMargin"],
                       "requiredSalesCagrFromTrailingRevenue": growth}}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sources", type=Path)
    args = parser.parse_args()
    print(json.dumps(audit(args.sources), indent=2, sort_keys=True, allow_nan=False))
