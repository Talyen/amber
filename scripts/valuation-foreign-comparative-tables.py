"""Read consolidated three-month income statements with reporting and USD columns."""
from collections import Counter
from datetime import date
from calendar import monthrange
import math
import re

from lxml import html

MONTHS = {name: month for month, name in enumerate((
    "", "january", "february", "march", "april", "may", "june",
    "july", "august", "september", "october", "november", "december",
))}
AMOUNT = re.compile(r"^-?\d[\d,]*(?:\.\d+)?$")
DATE = re.compile(r"\b(" + "|".join(MONTHS.keys() - {""}) + r")\s+(\d{1,2})", re.I)
CONSOLIDATED = re.compile(r"consolidated\s+(?:income\s+statements?|statements?\s+of\s+(?:income|operations))", re.I)


def cells(table):
    return [[" ".join(cell.text_content().split()) for cell in row.xpath("./td|./th")]
            for row in table.xpath(".//tr")]


def number(cell):
    cell = cell.strip().replace(" ", "")
    if cell.startswith("("):
        inner = cell[1:].removesuffix(")")
        return -float(inner.replace(",", "")) if AMOUNT.fullmatch(inner) else None
    return float(cell.replace(",", "")) if AMOUNT.fullmatch(cell) else None


def column_positions(rows, count):
    # Derive physical value cells from complete data rows, then preserve their
    # positions for rows where a value is blank or represented by a dash.
    candidates = Counter(
        tuple(index for index, cell in enumerate(row[1:], 1) if number(cell) is not None)
        for row in rows[4:]
    )
    complete = [(positions, frequency) for positions, frequency in candidates.items() if len(positions) == count]
    complete.sort(key=lambda item: item[1], reverse=True)
    if not complete or len(complete) > 1 and complete[0][1] == complete[1][1]:
        return None
    return complete[0][0]


def header(rows, filing, formation):
    head = rows[:6]
    text = " ".join(" ".join(row) for row in head)
    if not re.search(r"three\s+months?\s+ended", text, re.I):
        return None
    currencies = next(([cell.upper() for cell in row if re.fullmatch(r"RMB|CNY|US\$|USD(?:\s*\(.*?\))?", cell, re.I)]
                       for row in head if len([cell for cell in row if re.fullmatch(
                           r"RMB|CNY|US\$|USD(?:\s*\(.*?\))?", cell, re.I)]) >= 3), [])
    if len(currencies) < 3 or currencies[:2] != ["RMB", "RMB"]:
        return None
    years = next(([int(cell) for cell in row if re.fullmatch(r"20\d{2}", cell)] for row in head
                  if len([cell for cell in row if re.fullmatch(r"20\d{2}", cell)]) >= 2), [])
    date_cells = next(([cell for cell in row if DATE.search(cell)] for row in head
                       if any(DATE.search(cell) for cell in row)), [])
    dates = [DATE.search(cell) for cell in date_cells]
    if not dates:
        return None
    header_years = years or [int(match) for cell in date_cells for match in re.findall(r"20\d{2}", cell)]
    available = [year for year in header_years if year <= date.fromisoformat(formation).year]
    if not available:
        return None
    year = max(available)
    first = dates[0]
    try:
        end = date(year, MONTHS[first.group(1).lower()], int(first.group(2)))
    except ValueError:
        return None
    if (end.month not in (3, 6, 9, 12) or end.day != monthrange(end.year, end.month)[1] or
            not 0 <= (date.fromisoformat(formation) - end).days <= 125 or end.isoformat() > filing["filed"]):
        return None
    first_usd = next((i for i, unit in enumerate(currencies) if unit.startswith(("US$", "USD"))), len(currencies))
    if len(dates) >= len(currencies):
        matching = [i for i, match in enumerate(dates[:first_usd])
                    if (match.group(1).lower(), match.group(2)) == (first.group(1).lower(), first.group(2))]
    elif all((match.group(1).lower(), match.group(2)) == (first.group(1).lower(), first.group(2))
             for match in dates):
        matching = [0, 1]
    else:
        return None
    if len(years) >= len(currencies):
        prior = [i for i in matching if years[i] == year - 1 and currencies[i] in ("RMB", "CNY")]
        current = [i for i in matching if years[i] == year and currencies[i] in ("RMB", "CNY")]
    elif len(years) >= 2:
        prior = [matching[0]] if matching and years[0] == year - 1 else []
        current = [matching[1]] if len(matching) > 1 and years[1] == year else []
    else:
        prior = [i for i in matching if i < len(date_cells) and str(year - 1) in date_cells[i]
                 and currencies[i] in ("RMB", "CNY")]
        current = [i for i in matching if i < len(date_cells) and str(year) in date_cells[i]
                   and currencies[i] in ("RMB", "CNY")]
    if len(prior) != 1 or len(current) != 1:
        return None
    return end, prior[0], current[0], len(currencies)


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
            end, prior_col, current_col, count = info
            positions = column_positions(rows, count)
            if not positions:
                continue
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
                elif label.lstrip("\u2014–- ") == "diluted" and section in ("shares", "eps"):
                    metric = section
                if not metric:
                    continue
                if max(positions[prior_col], positions[current_col]) >= len(row):
                    if metric == "revenue" and label.startswith("total "):
                        found["conflict"] = True
                    continue
                prior_value = number(row[positions[prior_col]])
                current_value = number(row[positions[current_col]])
                if prior_value is None or current_value is None:
                    if metric == "revenue" and label.startswith("total "):
                        found["conflict"] = True
                    continue
                selected = [current_value, prior_value]
                priority = (2 if label.startswith("total ") else 1 if label.startswith("net ") else 0) if metric == "revenue" else (
                    2 if "ordinary shareholders" in label else 1 if "shareholders" in label else 0) if metric == "net" else 0
                previous_priority = found.get(metric + "Priority", -1)
                if priority > previous_priority:
                    found[metric] = selected
                    found[metric + "Priority"] = priority
                elif priority == previous_priority and metric in found and found[metric] != selected:
                    found["conflict"] = True
            if found.get("conflict") or not {"revenue", "operating", "net", "shares", "eps", "sharesScale"} <= found.keys():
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
