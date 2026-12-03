"""Read consolidated three-month income statements with reporting and USD columns."""
from datetime import date
import math
import re

from lxml import html

MONTHS = {name: month for month, name in enumerate((
    "", "january", "february", "march", "april", "may", "june",
    "july", "august", "september", "october", "november", "december",
))}
AMOUNT = re.compile(r"^\(?-?\d[\d,]*(?:\.\d+)?\)?$")
DATE = re.compile(r"\b(" + "|".join(MONTHS.keys() - {""}) + r")\s+(\d{1,2})", re.I)
CONSOLIDATED = re.compile(r"consolidated\s+(?:income\s+statements?|statements?\s+of\s+(?:income|operations))", re.I)


def cells(table):
    return [[" ".join(cell.text_content().split()) for cell in row.xpath("./td|./th")]
            for row in table.xpath(".//tr")]


def values(row):
    result = []
    for cell in row[1:]:
        cell = cell.strip().replace(" ", "")
        if cell == ")" and result:
            continue
        if AMOUNT.fullmatch(cell) or (cell.startswith("(") and AMOUNT.fullmatch(cell[1:])):
            result.append(-float(cell.strip("()").replace(",", "")) if cell.startswith("(")
                          else float(cell.replace(",", "")))
    return result


def header(rows, filing, formation):
    head = rows[:6]
    text = " ".join(" ".join(row) for row in head)
    if not re.search(r"three\s+months?\s+ended", text, re.I):
        return None
    currencies = next(([cell.upper() for cell in row if re.fullmatch(r"RMB|CNY|US\$|USD(?:\s*\(.*?\))?", cell, re.I)]
                       for row in head if len([cell for cell in row if re.fullmatch(
                           r"RMB|CNY|US\$|USD(?:\s*\(.*?\))?", cell, re.I)]) >= 2), [])
    if len(currencies) < 3 or currencies[:2] != ["RMB", "RMB"]:
        return None
    years = next(([int(cell) for cell in row if re.fullmatch(r"20\d{2}", cell)] for row in head
                  if len([cell for cell in row if re.fullmatch(r"20\d{2}", cell)]) >= 2), [])
    dates = next(([DATE.search(cell) for cell in row if DATE.search(cell)] for row in head
                  if any(DATE.search(cell) for cell in row)), [])
    if not dates:
        return None
    first = dates[0]
    year = date.fromisoformat(formation).year
    try:
        end = date(year, MONTHS[first.group(1).lower()], int(first.group(2)))
    except ValueError:
        return None
    if not 0 <= (date.fromisoformat(formation) - end).days <= 125 or end.isoformat() > filing["filed"]:
        return None
    # Prior and current year may be displayed in separate cells or within
    # complete dates. A third current-year quarter can appear in between.
    first_usd = next((i for i, unit in enumerate(currencies) if unit.startswith(("US$", "USD"))), len(currencies))
    if len(dates) >= len(currencies):
        matching = [i for i, match in enumerate(dates[:first_usd])
                    if (match.group(1).lower(), match.group(2)) == (first.group(1).lower(), first.group(2))]
    else:
        matching = [0, 1]
    if len(years) >= len(currencies):
        prior = [i for i in matching if years[i] == year - 1 and currencies[i] in ("RMB", "CNY")]
        current = [i for i in matching if years[i] == year and currencies[i] in ("RMB", "CNY")]
    elif len(years) >= 2:
        prior = [matching[0]] if years[0] == year - 1 else []
        current = [matching[1]] if len(matching) > 1 and years[1] == year else []
    else:
        # The year may be embedded in each date cell.
        date_cells = next(([cell for cell in row if DATE.search(cell)] for row in head
                           if len([cell for cell in row if DATE.search(cell)]) >= 2), [])
        prior = [i for i in matching if str(year - 1) in date_cells[i] and currencies[i] in ("RMB", "CNY")]
        current = [i for i in matching if str(year) in date_cells[i] and currencies[i] in ("RMB", "CNY")]
    if len(prior) != 1 or len(current) != 1:
        return None
    return end, prior[0], current[0]


def foreign_comparative_exhibit(filing, documents, formation):
    for filename, raw in documents.items():
        try:
            doc = html.fromstring(raw)
        except (ValueError, TypeError):
            continue
        grouped = {}
        for table in doc.xpath("//table"):
            before = " ".join(" ".join(table.xpath("preceding::text()[position() <= 60]")).split())
            heading = list(CONSOLIDATED.finditer(before))
            if not heading or re.search(r"non[- ]gaap|reconciliation|segment", before[heading[-1].end():], re.I):
                continue
            rows = cells(table)
            info = header(rows, filing, formation)
            if not info:
                continue
            end, prior_col, current_col = info
            unit = re.search(r"\b(?:in|amounts in|all amounts in|amounts expressed in)\s+(thousands|millions)\b", before, re.I)
            if not unit:
                unit = re.search(r"\bin\s+(thousands|millions)\b", " ".join(" ".join(row) for row in rows[:6]), re.I)
            if not unit:
                continue
            scale = 1000 if unit.group(1).lower() == "thousands" else 1_000_000
            key = (end, prior_col, current_col, scale)
            found = grouped.setdefault(key, {})
            section = ""
            for row in rows[3:]:
                if not row:
                    continue
                label = row[0].strip().lower().replace("’", "'")
                label = re.sub(r"\s*\(\d+\)", "", label)
                if "weighted average" in label and "share" in label and "ads" not in label:
                    section = "shares"
                    found["sharesScale"] = (1_000_000 if re.search(r"million shares|in millions", label) else
                                            1000 if "in thousands" in label else
                                            1 if re.search(r"except for share[, ]", before, re.I) else scale)
                elif ("per share" in label or "per ordinary share" in label) and "ads" not in label and "weighted" not in label:
                    section = "eps"
                elif "per ads" in label or "number of ads" in label:
                    section = "ads"
                metric = None
                if label in ("revenue", "revenues", "net revenues", "total revenue", "total revenues", "total net revenues"):
                    metric = "revenue"
                elif re.fullmatch(r"(?:\(loss\)/)?income from operations|operating (?:income|profit)", label):
                    metric = "operating"
                elif (label.startswith("net income attributable to") and
                      not re.search(r"non.?controlling|non.?gaap|basic|diluted", label)):
                    metric = "net"
                elif label.lstrip("—–- ") == "diluted" and section in ("shares", "eps"):
                    metric = section
                nums = values(row)
                if metric and (metric not in found or metric == "net" and "ordinary shareholders" in label) and len(nums) > max(prior_col, current_col):
                    found[metric] = [nums[current_col], nums[prior_col]]
            if not {"revenue", "operating", "net", "shares", "eps", "sharesScale"} <= found.keys():
                continue
            if min(found["revenue"] + found["shares"]) <= 0:
                continue
            share_scale = found["sharesScale"]
            if any(abs(net * scale - eps * shares * share_scale) >
                   0.0051 * shares * share_scale + max(2 * scale, 0.012 * abs(net * scale))
                   for net, eps, shares in zip(found["net"], found["eps"], found["shares"])):
                continue
            try:
                start = date(end.year, end.month - 2, 1)
                prior_end, prior_start = end.replace(year=end.year - 1), start.replace(year=start.year - 1)
            except ValueError:
                continue
            periods = {"revenueTag": "revenue"}
            for index, (name, begin, finish) in enumerate((("current", start, end), ("prior", prior_start, prior_end))):
                periods[name] = {"start": begin.isoformat(), "end": finish.isoformat(),
                                 "days": (finish - begin).days + 1,
                                 "revenue": found["revenue"][index] * scale,
                                 "operatingIncome": found["operating"][index] * scale}
            current, prior = [value * share_scale for value in found["shares"]]
            return {"filing": {**filing, "periodEnd": end.isoformat()}, "periods": periods,
                    "shares": {"accession": filing["accession"], "current": current, "prior": prior,
                               "logShareGrowth": math.log(current / prior)},
                    "net": found["net"][0] * scale, "currency": "CNY",
                    "source": {"document": filename, "method": "comparative-consolidated-tables",
                               "dilutedEps": found["eps"]}}
    return None
