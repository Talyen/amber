"""Read comparative operating statements from periodic foreign SEC exhibits."""

from datetime import date, datetime
from decimal import Decimal, InvalidOperation
import math
import re

from lxml import html

MONTHS = {datetime(2000, month, 1).strftime("%B").lower(): month for month in range(1, 13)}
AMOUNT = re.compile(r"^\(?-?\d[\d,]*(?:\.\d+)?\)?$")
HEADER = re.compile(r"\bthree months ended\s+([a-z]+)\s+(\d{1,2})\s*,?", re.I)
CURRENCY = re.compile(r"\bin\s*(€|eur|\$|usd|£|gbp)\s+millions\s*,?\s*except\s+share\s+and\s+per.share\s+data", re.I)
CURRENCIES = {"€": "EUR", "eur": "EUR", "$": "USD", "usd": "USD", "£": "GBP", "gbp": "GBP"}


def number(text):
    text = text.strip().replace(" ", "")
    if not AMOUNT.fullmatch(text):
        return None
    negative = text.startswith("(")
    try:
        value = Decimal(text.strip("()").replace(",", ""))
    except InvalidOperation:
        return None
    return float(-value if negative else value)


def foreign_exhibit(filing, documents, formation):
    """Select a same-document quarter with verified per-share reconciliation."""
    for filename, raw in documents.items():
        try:
            doc = html.fromstring(raw)
        except (ValueError, TypeError):
            continue
        for table in doc.xpath("//table"):
            rows = [[" ".join(cell.text_content().split()) for cell in tr.xpath("./td|./th")]
                    for tr in table.xpath(".//tr")]
            flat = [" ".join(cell for cell in row if cell) for row in rows]
            header_text = " ".join(flat[:5])
            match = HEADER.search(header_text)
            if not match or match.group(1).lower() not in MONTHS:
                continue
            try:
                end = date.fromisoformat(filing["periodEnd"])
            except (ValueError, TypeError):
                continue
            if (end.month, end.day) != (MONTHS[match.group(1).lower()], int(match.group(2))):
                continue
            if not 0 <= (date.fromisoformat(formation) - end).days <= 125:
                continue
            years = next(([cell for cell in row if re.fullmatch(r"20\d{2}", cell)] for row in rows
                          if str(end.year) in row and str(end.year - 1) in row), None)
            if not years or years[:2] != [str(end.year), str(end.year - 1)] or len(years) < 2:
                continue
            before = " ".join(table.xpath("preceding::text()[position() <= 55]"))
            currency = CURRENCY.search(" ".join(before.split()))
            if not currency:
                continue
            amounts = {}
            section = ""
            count = len(years)
            for cells in rows:
                if not cells:
                    continue
                label = cells[0].strip().lower()
                if "earnings per share" in label:
                    section = "eps"
                elif "weighted-average" in label and "shares" in label:
                    section = "shares"
                key = None
                if label in ("revenue", "total revenue", "revenues", "total revenues"):
                    key = "revenue"
                elif label in ("operating income", "income from operations", "operating profit"):
                    key = "operating"
                elif label in ("net income attributable to owners of the parent",
                               "net income attributable to shareholders", "net income"):
                    key = "net"
                elif label == "diluted" and section in ("shares", "eps"):
                    key = section
                if key is None or key in amounts:
                    continue
                numeric = [number(cell) for cell in cells[1:] if cell]
                numeric = [item for item in numeric if item is not None]
                if len(numeric) == count + 1 and "note" in header_text.lower():
                    numeric = numeric[1:]
                if len(numeric) == count:
                    amounts[key] = numeric[:2]
            if set(amounts) != {"revenue", "operating", "net", "shares", "eps"}:
                continue
            if any(x <= 0 for x in amounts["revenue"] + amounts["shares"]):
                continue
            # EPS provides an independent check on statement and share units.
            net, eps, diluted = amounts["net"][0], amounts["eps"][0], amounts["shares"][0]
            if abs(net * 1_000_000 - eps * diluted) > max(1_000_000, 0.012 * abs(net * 1_000_000)):
                continue
            try:
                prior_end = end.replace(year=end.year - 1)
                start = date(end.year, end.month - 2, 1)
                prior_start = start.replace(year=start.year - 1)
            except ValueError:
                continue
            periods = {"revenueTag": "revenue"}
            for index, (name, begin, finish) in enumerate((("current", start, end), ("prior", prior_start, prior_end))):
                periods[name] = {"start": begin.isoformat(), "end": finish.isoformat(),
                                 "days": (finish - begin).days + 1,
                                 "revenue": amounts["revenue"][index] * 1_000_000,
                                 "operatingIncome": amounts["operating"][index] * 1_000_000}
            shares = {"accession": filing["accession"], "current": amounts["shares"][0], "prior": amounts["shares"][1],
                      "logShareGrowth": math.log(amounts["shares"][0] / amounts["shares"][1])}
            return {"filing": filing, "periods": periods, "shares": shares, "net": amounts["net"][0] * 1_000_000,
                    "currency": CURRENCIES[currency.group(1).lower()],
                    "source": {"document": filename, "method": "comparative-quarter-table",
                               "dilutedEps": amounts["eps"]}}
    return None
