"""Read the complete common-stock schedule in an original KRE filing."""

from datetime import date
from html import unescape
import json
from pathlib import Path
import re
import runpy
import sys


def read_holdings(body, holdings_date):
    shared = runpy.run_path(Path(__file__).with_name("read-valuation-ivv-2014-roster.py"))
    table = shared["Rows"]()
    dollars = shared["whole_dollars"]
    headings = list(re.finditer(
        r">\s*(SPDR[^<]{0,100} ETF)\s*<(?:(?!<TABLE).){0,450}SCHEDULE OF INVESTMENTS",
        body, re.IGNORECASE | re.DOTALL,
    ))
    index = next(i for i, match in enumerate(headings) if "REGIONAL BANKING" in match[1].upper())
    opening = headings[index]
    closing = next(match for match in headings[index + 1:] if match[1] != opening[1])
    section = body[opening.start():closing.start()]
    title = unescape(re.sub(r"<[^>]+>", " ", re.split(r"<table\b", section, maxsplit=1, flags=re.IGNORECASE)[0]))
    expected = f"{holdings_date:%B} {holdings_date.day}, {holdings_date.year}"
    if expected not in " ".join(title.split()):
        raise ValueError(f"Missing KRE holdings period {expected} in the schedule heading")
    table.feed(section)
    rows = [row for row in table.rows if row]
    first = next(i for i, row in enumerate(rows) if row[0].startswith("COMMON STOCKS \u2014"))
    last = next(i for i, row in enumerate(rows) if row[0].startswith("TOTAL COMMON STOCKS"))
    total = dollars(rows[last + 1][-1])
    holdings = []
    industry = None
    industry_value = 0
    for row in rows[first + 1:last]:
        label = row[0]
        if len(row) == 1 and " \u2014 " in label and industry is None:
            industry = label.split(" \u2014 ", 1)[0]
            industry_value = 0
            continue
        if len(row) == 1 and industry and dollars(label) == industry_value:
            industry = None
            continue
        if len(row) != 3 or not industry:
            raise ValueError(f"Unrecognized KRE equity schedule row {row}")
        shares, value = map(dollars, row[1:])
        if shares is None or shares <= 0 or value is None or value <= 0:
            raise ValueError(f"Invalid KRE holding {row}")
        name = re.sub(r"\s*(?:\([a-z]\))+\s*$", "", label)
        holdings.append({"name": name, "filedName": label, "filedIndustry": industry, "shares": shares, "valueUsd": value})
        industry_value += value
    if industry or not holdings or sum(row["valueUsd"] for row in holdings) != total:
        raise ValueError("KRE stock rows do not sum to the complete schedule's stock total")
    return {"stockValueUsd": total, "equities": holdings}


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: read-valuation-kre-2014-roster.py HOLDINGS_DATE < FILING_HTML")
    print(json.dumps(read_holdings(sys.stdin.buffer.read().decode("utf-8"), date.fromisoformat(sys.argv[1]))))
