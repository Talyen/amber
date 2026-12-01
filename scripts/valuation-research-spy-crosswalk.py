"""Read the date and security identifiers from the original SPY daily holdings workbook."""

from datetime import date
from io import BytesIO
import json
import re
import sys
from xml.etree import ElementTree as ET
from zipfile import ZipFile


def crosswalk(raw):
    with ZipFile(BytesIO(raw)) as workbook:
        manifest = ET.fromstring(workbook.read("xl/workbook.xml"))
        sheet, = manifest.findall(".//{*}sheet")
        if sheet.get("name") != "holdings":
            raise ValueError("Expected the State Street holdings worksheet")
        relationship = next(value for key, value in sheet.attrib.items() if key.endswith("}id"))
        links = ET.fromstring(workbook.read("xl/_rels/workbook.xml.rels"))
        target, = [link.get("Target") for link in links if link.get("Id") == relationship]
        if not re.fullmatch(r"worksheets/sheet[0-9]+\.xml", target):
            raise ValueError("Unexpected holdings worksheet relationship")
        strings = [
            "".join(text.text or "" for text in item.findall(".//{*}t"))
            for item in ET.fromstring(workbook.read("xl/sharedStrings.xml")).findall("{*}si")
        ]
        rows = ET.fromstring(workbook.read("xl/" + target)).findall(".//{*}row")
    cells = {}
    for row in rows:
        for cell in row.findall("{*}c"):
            value = cell.findtext("{*}v")
            if value is not None:
                cells[cell.get("r")] = strings[int(value)] if cell.get("t") == "s" else value
    if [cells.get(key) for key in ("A2", "B2", "A3", "B5", "C5", "H5")] != [
        "Ticker Symbol:", "SPY", "Holdings:", "Ticker", "Identifier", "Local Currency"
    ]:
        raise ValueError("Unexpected State Street holdings format")
    match = re.fullmatch(r"As of (\d{2})-([A-Za-z]{3})-(\d{4})", cells.get("B3", ""))
    if not match:
        raise ValueError("Missing the SPY workbook date")
    day, month, year = match.groups()
    months = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")
    holdings_date = date(int(year), months.index(month) + 1, int(day)).isoformat()
    holdings = {}
    for row in rows:
        number = row.get("r")
        if int(number) <= 5 or cells.get("H" + number) != "USD":
            continue
        cusip = cells.get("C" + number, "")
        ticker = cells.get("B" + number, "").strip()
        if not re.fullmatch(r"[0-9A-Z]{9}", cusip) or not ticker:
            continue
        if cusip in holdings:
            raise ValueError("Repeated CUSIP in the SPY holdings sheet")
        holdings[cusip] = {"ticker": ticker, "sourceRow": int(number)}
    if not holdings:
        raise ValueError("The SPY workbook has no USD holdings identifiers")
    return {"date": holdings_date, "holdings": holdings}


if __name__ == "__main__":
    print(json.dumps(crosswalk(sys.stdin.buffer.read()), separators=(",", ":")))
