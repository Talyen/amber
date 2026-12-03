"""Recover a lagged iShares roster from an original complete SEC schedule."""

import hashlib
import json
import re
import sys
from datetime import date, datetime
from html import unescape
from html.parser import HTMLParser
from pathlib import Path
from zoneinfo import ZoneInfo


class Rows(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.rows = []
        self.row = None
        self.cell = None
        self.footnote = 0

    def handle_starttag(self, tag, attrs):
        if tag == "tr":
            self.row = []
        elif tag == "td" and self.row is not None:
            self.cell = []
        elif tag == "sup":
            self.footnote += 1
        elif tag == "br" and self.cell is not None:
            self.cell.append(" ")

    def handle_data(self, data):
        if self.cell is not None and not self.footnote:
            self.cell.append(data)

    def handle_endtag(self, tag):
        if tag == "sup":
            self.footnote -= 1
        elif tag == "td" and self.cell is not None:
            self.row.append(" ".join("".join(self.cell).split()))
            self.cell = None
        elif tag == "tr" and self.row is not None:
            self.rows.append([cell for cell in self.row if cell and cell != "$"])
            self.row = None


def whole_dollars(value):
    value = value.replace(" ", "")
    return int(value.replace(",", "")) if re.fullmatch(r"[\d,]+", value) else None


def derivative_dollars(value):
    value = value.replace("$", "").strip()
    if value.startswith("(") and value.endswith(")"):
        dollars = whole_dollars(value[1:-1])
        return None if dollars is None else -dollars
    return whole_dollars(value)


FUND_SCHEDULES = {
    "IVV": (r"500", r"MID-CAP", "E-mini S&P 500"),
    "IJH": (r"MID-CAP", r"SMALL-CAP", "E-mini S&P MidCap 400"),
    "IJR": (r"SMALL-CAP", r"TOTAL U\.S\. STOCK MARKET", None),
}


def read_holdings(body, holdings_date, form, fund="IVV"):
    if form != "N-Q":
        full = re.search(r"Item(?:&nbsp;|\s)+6\.", body, re.IGNORECASE)
        if full is None:
            raise ValueError("Missing the Item 6 complete investment schedules")
        body = body[full.end():]
    title, following_title, futures_name = FUND_SCHEDULES[fund]
    heading = re.search(rf"CORE\s+S&amp;P\s+{title}\s+ETF", body, re.IGNORECASE)
    if heading is None:
        raise ValueError(f"Missing {fund} fund heading")
    next_fund = re.search(rf"CORE\s+S&amp;P\s+{following_title}\s+ETF", body[heading.end():], re.IGNORECASE)
    if next_fund is None:
        raise ValueError("Missing the next fund heading")
    section = body[heading.start():heading.end() + next_fund.start()]
    filed_date = rf"{holdings_date:%B}\s+{holdings_date.day},\s+{holdings_date.year}"
    if not re.search(filed_date, unescape(section)):
        raise ValueError(f"Unexpected {fund} holdings date")
    table = Rows()
    table.feed(section)
    parsed = []
    totals = {}
    asset = None
    next_total = None
    cash_name = None
    other_assets_less_liabilities = None
    for cells in table.rows:
        if not cells:
            continue
        name = cells[0]
        if next_total:
            totals[next_total] = -whole_dollars(cells[-2].removeprefix("(")) if next_total == "short-position" else whole_dollars(cells[-1])
            next_total = None
        elif name.startswith("SHORT POSITIONS"):
            asset = "short-position"
        elif name.startswith("COMMON STOCKS") and asset != "short-position":
            asset = "common-stock"
        elif name.startswith("SHORT-TERM INVESTMENTS"):
            asset = "money-market"
        elif name.startswith("TOTAL COMMON STOCKS"):
            if len(cells) > 1:
                totals["common-stock"] = whole_dollars(cells[-1])
            else:
                next_total = "common-stock"
            asset = None
        elif name.startswith("TOTAL SHORT-TERM INVESTMENTS"):
            if len(cells) > 1:
                totals["money-market"] = whole_dollars(cells[-1])
            else:
                next_total = "money-market"
            asset = None
        elif name.startswith("TOTAL INVESTMENTS IN SECURITIES"):
            if len(cells) > 1:
                totals["investments-in-securities"] = whole_dollars(cells[-1])
            else:
                next_total = "investments-in-securities"
        elif name.startswith("TOTAL SHORT POSITIONS"):
            next_total = "short-position"
            asset = None
        elif name.startswith("Other Assets, Less Liabilities"):
            other_assets_less_liabilities = (-whole_dollars(cells[-2].removeprefix("("))
                                              if cells[-1] == ")" else whole_dollars(cells[-1]))
        elif name.startswith("NET ASSETS"):
            totals["net-assets"] = whole_dollars(cells[-1])
        elif asset == "money-market" and len(cells) == 1 and name.startswith("BlackRock Cash Funds"):
            cash_name = name
        elif asset == "money-market" and cash_name and len(cells) == 3 and name.endswith("%"):
            parsed.append({"asset": asset, "name": cash_name, "shares": whole_dollars(cells[1]),
                           "valueUsd": whole_dollars(cells[2]), "filedYield": name})
            cash_name = None
        elif asset == "short-position" and len(cells) == 5 and cells[2] == cells[4] == ")":
            parsed.append({"asset": asset, "name": name, "shares": -whole_dollars(cells[1].removeprefix("(")),
                           "valueUsd": -whole_dollars(cells[3].removeprefix("("))})
        elif asset == "common-stock" and len(cells) >= 3 and whole_dollars(cells[-2]) is not None and whole_dollars(cells[-1]) is not None:
            parsed.append({"asset": asset, "name": name, "shares": whole_dollars(cells[-2]), "valueUsd": whole_dollars(cells[-1])})
        elif futures_name and len(cells) == 5 and whole_dollars(name) is not None and cells[1].startswith(futures_name):
            parsed.append({"asset": "futures", "name": cells[1], "contracts": whole_dollars(name), "exchange": cells[2],
                           "notionalUsd": derivative_dollars(cells[3]), "unrealizedAppreciationUsd": derivative_dollars(cells[4])})
        elif futures_name and len(cells) == 6 and name == futures_name:
            parsed.append({"asset": "futures", "name": f"{name} ({cells[2]})", "contracts": whole_dollars(cells[1]),
                           "exchange": cells[3], "notionalUsd": derivative_dollars(cells[4]),
                           "unrealizedAppreciationUsd": derivative_dollars(cells[5])})
    for group in ("common-stock", "money-market", "short-position"):
        if sum(row["valueUsd"] for row in parsed if row["asset"] == group) != totals.get(group, 0):
            raise ValueError(f"Position values disagree with the filed {group} subtotal")
    if totals["common-stock"] + totals["money-market"] != totals["investments-in-securities"]:
        raise ValueError("Investment subtotals disagree with the filing")
    if totals["investments-in-securities"] + totals.get("short-position", 0) + other_assets_less_liabilities != totals["net-assets"]:
        raise ValueError("Investment total and other assets do not reconcile to net assets")
    futures = [row for row in parsed if row["asset"] == "futures"]
    if futures_name and (len(futures) != 1 or any(futures[0][field] is None for field in
                                                ("contracts", "notionalUsd", "unrealizedAppreciationUsd"))):
        raise ValueError(f"Missing original {fund} futures disclosure")
    if not futures_name and any("Number of Contracts" in cells for cells in table.rows):
        raise ValueError(f"Unexpected {fund} derivative schedule")
    rows = [{"row": index, **row} for index, row in enumerate(parsed, 1)]
    return {"rows": rows, "totals": totals, "originalHoldings": len(rows)}


def main(filing, header, destination, fund="IVV"):
    raw = Path(filing).read_bytes()
    index = Path(header).read_bytes()
    accession = Path(header).name.removesuffix("-index.htm")
    form_match = re.search(rb"<strong>Form (N-Q|N-CSRS?)</strong>", index)
    if not re.fullmatch(r"\d{10}-\d{2}-\d{6}", accession) or not form_match:
        raise ValueError("Expected an original iShares N-Q, N-CSR or N-CSRS filing index")
    form = form_match[1].decode()
    base = f"/Archives/edgar/data/1100663/{accession.replace('-', '')}/"
    primary = base + Path(filing).name
    if f'href="{primary}"'.encode() not in index:
        raise ValueError("The filing index does not reference the supplied iShares schedule")
    accepted = re.search(rb"Accepted</div>\s*<div[^>]*>([\d:-]+ [\d:]+)</div>", index)
    period = re.search(rb"Period of Report</div>\s*<div[^>]*>([\d-]+)</div>", index)
    if not accepted or not period:
        raise ValueError("Missing SEC filing period or acceptance timestamp")
    published = datetime.fromisoformat(accepted[1].decode()).replace(tzinfo=ZoneInfo("America/New_York"))
    holdings_date = date.fromisoformat(period[1].decode())
    if published.date() <= holdings_date:
        raise ValueError("The holdings schedule was published before the reporting period ended")
    data = read_holdings(raw.decode("utf-8"), holdings_date, form, fund)
    receipt = {
        "schemaVersion": 1,
        "fund": fund,
        "accession": accession,
        "holdingsDate": holdings_date.isoformat(),
        "publishedAt": published.isoformat(),
        "source": "https://www.sec.gov" + primary,
        "indexSource": "https://www.sec.gov" + base + Path(header).name,
        "filingSha256": hashlib.sha256(raw).hexdigest(),
        "indexSha256": hashlib.sha256(index).hexdigest(),
        **({"form": form} if form != "N-Q" else {}),
        **data,
    }
    with Path(destination).open("x", encoding="utf-8") as handle:
        json.dump(receipt, handle, indent=2, ensure_ascii=False)
        handle.write("\n")


if __name__ == "__main__":
    if len(sys.argv) not in (4, 5) or len(sys.argv) == 5 and sys.argv[4] not in FUND_SCHEDULES:
        raise SystemExit("Usage: read-valuation-ivv-2014-roster.py FILING_HTML INDEX_HTML OUTPUT_JSON [IVV|IJH|IJR]")
    main(*sys.argv[1:])
