"""Cross-check no-cost benchmark inputs on the already-explored June 2020 pilot."""

import argparse
from datetime import date, datetime, timedelta
from decimal import Decimal
from hashlib import sha256
from io import BytesIO
import json
from math import prod
from pathlib import Path
import runpy

from lxml import etree
from openpyxl import load_workbook

RESEARCH = Path("research/valuation")
POSITION = {"SPY": "78462F103", "MDY": "78467Y107", "IJR": "464287804"}
DOLT_REVISION = "slqdfati3pid08mhdgcva29g1a5mfshh"
EARLY_CLOSURES = {"2020-07-03", "2020-09-07", "2020-11-26"}
OVERLAP_START = "2020-11-30"
CALENDAR = "https://ir.theice.com/press/news-details/2020/NYSE-Group-Announces-2021-2022-and-2023-Holiday-and-Early-Closings-Calendar/default.aspx"


def dated_cash(records, first, last):
    exact = {}
    for session, amount in records:
        if not first <= session <= last:
            continue
        if session in exact or not amount.is_finite() or amount <= 0:
            raise ValueError(f"Invalid sponsor distribution on {session}.")
        exact[session] = amount
    return exact


def state_street_distributions(raw, ticker, first, last):
    book = load_workbook(BytesIO(raw), read_only=True, data_only=True)
    try:
        rows = book["dividend"].values
        if next(rows)[:9] != ("FUND NAME", "TICKER", "CUSIP", "EX-DATE", "RECORD DATE", "PAYABLE DATE",
                              "DIVIDEND ($)", "SHORT TERM CAPITAL GAIN ($)", "LONG TERM CAPITAL GAIN ($)"):
            raise ValueError("The State Street distribution workbook changed schema.")
        return dated_cash((
            (datetime.strptime(row[3], "%m/%d/%Y").date().isoformat(),
             sum(Decimal(str(value).strip() or "0") for value in row[6:9] if value is not None))
            for row in rows if (row[1], row[2]) == (ticker, POSITION[ticker])
        ), first, last)
    finally:
        book.close()


def ishares_distributions(raw, first, last):
    namespace = {"s": "urn:schemas-microsoft-com:office:spreadsheet"}
    # The publisher's SpreadsheetML has malformed text elsewhere. Verify that
    # recovery did not touch the distribution table used for this comparison.
    parser = etree.XMLParser(recover=True, resolve_entities=False, no_network=True)
    document = etree.fromstring(raw, parser)
    section = document.find("./s:Worksheet[@s:Name='Distributions']", namespace)
    table = section.findall("./s:Table/s:Row", namespace)
    if any(section.sourceline <= error.line <= table[-1].sourceline for error in parser.error_log):
        raise ValueError("The iShares distribution sheet is malformed.")
    rows = [[cell.text for cell in row.findall("./s:Cell/s:Data", namespace)] for row in table]
    if rows[0] != ["Record Date", "Ex-Date", "Payable Date", "Total Distribution", "Income",
                   "ST Cap Gains", "LT Cap Gains", "Return of Capital"] or not all(len(row) == 8 for row in rows):
        raise ValueError("The iShares distribution workbook changed schema.")
    records = []
    for row in rows[1:]:
        session = datetime.strptime(row[1], "%b %d, %Y").date().isoformat()
        if not first <= session <= last:
            continue
        amount = Decimal(row[3])
        components = row[4:]
        disclosed = sum(Decimal(value) for value in components if value != "--")
        if amount < disclosed or ("--" not in components and amount != disclosed):
            raise ValueError(f"The iShares distribution fields disagree on {session}.")
        records.append((session, amount))
    return dated_cash(records, first, last)


def growth(quotes, dividends, first, last):
    reinvestments = (1 + dividends[session] / quotes[session]
                     for session in sorted(dividends) if first < session <= last)
    return quotes[last] / quotes[first] * prod(reinvestments, start=Decimal(1))
