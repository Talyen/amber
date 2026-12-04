"""Read TWD consolidated quarters with a separate diluted EPS note."""
from calendar import monthrange
from datetime import date, datetime
from math import isfinite, log
import re

from lxml import html


def twd_quarter(filing, documents, formation):
    for filename, raw in documents.items():
        if b"New Taiwan Dollars" not in raw:
            continue
        doc = html.fromstring(raw)
        results = {}
        for table in doc.xpath("//table"):
            rows = [[text for cell in tr.xpath("./td|./th") if (text := " ".join(cell.text_content().split()))]
                    for tr in table.xpath("./tr|./tbody/tr")]
            rows = [row for row in rows if row]
            if len(rows) < 4 or len(rows[0]) != 2 or len(rows[1]) != 4:
                continue
            quarter = re.fullmatch(r"(?:For the )?Three Months Ended ([A-Za-z]+ \d{1,2})", rows[0][0], re.I)
            if not quarter or not rows[0][1].lower().endswith("months ended " + quarter[1].lower()):
                continue
            try:
                year, prior, *repeated = map(int, rows[1])
                end = datetime.strptime(f"{quarter[1]} {year}", "%B %d %Y").date()
            except ValueError:
                continue
            if (prior != year - 1 or repeated != [year, prior] or end.month not in (3, 6, 9, 12)
                    or end.day != monthrange(year, end.month)[1] or end.isoformat() > filing["filed"]
                    or not 0 <= (date.fromisoformat(formation) - end).days <= 125):
                continue
            found = results.setdefault(end, {})
            before = " ".join(" ".join(table.xpath("preceding::text()[position() <= 100]")).split())
            statement = (rows[2] == ["Amount", "%"] * 4
                         and re.search(r"CONSOLIDATED STATEMENTS OF COMPREHENSIVE INCOME\s*\(In Thousands of New Taiwan Dollars", before, re.I))
            metrics = {
                "net revenue": "revenue", "income from operations": "operating",
            } if statement else {
                "net income available to common shareholders of the parent": "net",
                "weighted average number of common shares used in the computation of diluted eps (in thousands)": "shares",
                "diluted eps (in dollars)": "eps",
            }
            for row in rows[2:]:
                label = re.sub(r" \(Notes? [\d, and]+\)$", "", row[0]).lower()
                metric = metrics.get(label)
                if metric is None or len(row) != (9 if statement else 5):
                    continue
                try:
                    pair = tuple(float(v.strip("$").replace(",", "")) for v in (row[1], row[3 if statement else 2]))
                except ValueError:
                    continue
                if all(isfinite(value) for value in pair):
                    found.setdefault(metric, set()).add(pair)
        for end, found in sorted(results.items(), reverse=True):
            required = ("revenue", "operating", "net", "shares", "eps")
            if any(len(found.get(k, ())) != 1 for k in required):
                continue
            revenue, operating, net, shares, eps = [next(iter(found[k])) for k in required]
            if min(*revenue, *net, *shares, *eps) <= 0 or any(abs(n / s - e) > 0.0051 for n, s, e in zip(net, shares, eps)):
                continue
            periods = {"revenueTag": "net revenue"}
            for i, key in enumerate(("current", "prior")):
                finish = end.replace(year=end.year - i)
                start = finish.replace(month=finish.month - 2, day=1)
                periods[key] = {"start": start.isoformat(), "end": finish.isoformat(), "days": (finish - start).days + 1,
                                "revenue": revenue[i] * 1000, "operatingIncome": operating[i] * 1000}
            return {"filing": {**filing, "periodEnd": end.isoformat()}, "periods": periods, "currency": "TWD",
                    "shares": {"current": shares[0] * 1000, "prior": shares[1] * 1000,
                               "logShareGrowth": log(shares[0] / shares[1]), "accession": filing["accession"]},
                    "net": net[0] * 1000, "source": {"document": filename, "method": "twd-quarter-and-diluted-eps-note",
                                                     "dilutedEps": list(eps)}}
    return None
