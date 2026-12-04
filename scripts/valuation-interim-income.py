"""Normalize comparative quarters disclosed in formal consolidated earnings tables."""
from calendar import monthrange
from datetime import date, datetime, timedelta
from itertools import chain
import math
import re

from lxml import html

MONEY = {"$": "USD", "£": "GBP", "€": "EUR"}
AMOUNT = r"(?:\(\d[\d,]*(?:\.\d+)?\)|-?\d[\d,]*(?:\.\d+)?)"


def label(text):
    return " ".join(text.lower().split()).replace("–", "-").strip()


def value(text):
    raw = text.strip().lstrip("$£€").removesuffix("p")
    if not re.fullmatch(AMOUNT, raw):
        return None
    return float(raw.replace(",", "").replace("(", "-").replace(")", ""))


def make_result(filing, filename, method, currency, spans, fields, scale, eps_precision):
    if set(fields) != {"net", "shares", "eps", "revenue", "operating"}:
        return None
    periods = {"revenueTag": "reported consolidated revenue"}
    for i, (begin, end) in enumerate(spans):
        revenue, operating, net, shares, eps = (fields[k][i] for k in ("revenue", "operating", "net", "shares", "eps"))
        if min(revenue, shares) <= 0 or not 80 <= (end - begin).days <= 100:
            return None
        # Check both periods. The statement and share count are rounded to the displayed units.
        if abs(net - eps * shares) > (eps_precision / 2 * shares + abs(eps) / 2 + 1):
            return None
        periods[("current", "prior")[i]] = {"start": begin.isoformat(), "end": end.isoformat(),
            "days": (end - begin).days + 1, "revenue": revenue * scale, "operatingIncome": operating * scale}
    current, prior = fields["shares"]
    return {"filing": {**filing, "periodEnd": spans[0][1].isoformat()}, "periods": periods,
            "shares": {"current": current * scale, "prior": prior * scale, "accession": filing["accession"],
                       "logShareGrowth": math.log(current / prior)},
            "net": fields["net"][0] * scale, "currency": currency,
            "source": {"method": method, "document": filename, "dilutedEps": fields["eps"]}}


def table_header(row, document_text):
    separate = re.fullmatch(r"for the quarter ended (\d{1,2} [a-z]+)", label(row[0])) if row else None
    if separate and len(row) == 3:
        columns = [re.fullmatch(r"(20\d\d) ([$£€])m", cell) for cell in row[1:]]
        if not all(columns) or columns[0][2] != columns[1][2]:
            return None
        dates = [datetime.strptime(separate[1] + " " + m[1], "%d %B %Y").date() for m in columns]
        return dates, MONEY[columns[0][2]], 2
    if len(row) < 2:
        return None
    heads = [re.fullmatch(r"Q([1-4]) (20\d\d) ([$£€]m|millions)", cell, re.I) for cell in row[:2]]
    if not all(heads) or heads[0][1] != heads[1][1] or heads[0][3] != heads[1][3]:
        return None
    month = int(heads[0][1]) * 3
    dates = [date(int(m[2]), month, monthrange(int(m[2]), month)[1]) for m in heads]
    if any("three months ended " + end.strftime("%d %B %Y").lower() not in document_text for end in dates):
        return None
    return dates, MONEY.get(heads[0][3][0]), len(row)


def tabular(filing, filename, doc, formation):
    text = label(doc.text_content())
    records = {}
    for table in doc.xpath("//table"):
        rows = ([cell_text for cell in tr.xpath("./td|./th") if (cell_text := " ".join(cell.text_content().split()))]
                for tr in table.xpath("./tr|./tbody/tr|./thead/tr"))
        first = next((r for r in rows if r), [])
        header = table_header(first, text)
        if not header:
            continue
        dates, currency, count = header
        if (dates[0].year != dates[1].year + 1 or dates[0] > date.fromisoformat(filing["filed"])
                or not 0 <= (formation - dates[0]).days <= 125
                or any(end.day != monthrange(end.year, end.month)[1] or end.month < 3 for end in dates)):
            continue
        dates = tuple(dates)
        record = records.setdefault(dates, {"currencies": set(), "fields": {}, "epsPrecision": set()})
        before = label(" ".join(table.xpath("preceding::text()[normalize-space()][position()<=5]")))[-190:]
        is_income = bool(re.search(r"(?:income statement|statement of (?:comprehensive )?income)(?:\s*:\s*q[1-4] 20\d\d)?$", before))
        if currency and (not is_income or re.search(r"(?:adjusted|core|underlying|non.gaap)[^.:;]{0,55}(?:income statement|statement of .*income)", before)):
            continue
        if currency:
            record["currencies"].add(currency)
        for row in chain((first,), rows):
            if len(row) != count + 1:
                continue
            title = label(row[0])
            key = None
            if currency:
                if title in {"total revenue", "turnover"}:
                    key = "revenue"
                elif title == "operating profit":
                    key = "operating"
                elif title in {"profit attributable to shareholders", "profit for the period"}:
                    key = "net"
                elif title.startswith(("diluted earnings per share", "diluted earnings per $")):
                    key = "eps"
            if "diluted" in title and "weighted average number of" in title and "shares" in title and ("millions" in title or not currency):
                key = "shares"
            if key:
                pair = tuple(value(c) for c in row[1:3])
                if None in pair:
                    continue
                if key == "eps":
                    pence = all(c.endswith("p") for c in row[1:3])
                    if any(c.endswith("p") for c in row[1:3]) != pence or (pence and currency != "GBP"):
                        continue
                    pair = tuple(v / (100 if pence else 1) for v in pair)
                    record["epsPrecision"].add(0.001 if pence else 0.01)
                record["fields"].setdefault(key, set()).add(pair)
    for ends, record in sorted(records.items(), reverse=True):
        if len(record["currencies"]) != 1 or len(record["epsPrecision"]) != 1 or any(len(v) != 1 for v in record["fields"].values()):
            continue
        fields = {k: next(iter(v)) for k,v in record["fields"].items()}
        spans = [(date(end.year, end.month - 2, 1), end) for end in ends]
        result = make_result(filing, filename, "reported-quarter-income-and-share-tables",
                             next(iter(record["currencies"])), spans, fields, 1e6, next(iter(record["epsPrecision"])))
        if result:
            return result
    return None


def flattened(filing, filename, doc, formation, catalog):
    # Some filers supply a single accessible text block alongside each income-statement image.
    for item in doc.xpath('//*[not(*) and contains(text(),"Three months ended")]'):
        text = " ".join(item.text.split()) if item.text else ""
        if "Summary US GAAP Consolidated Statements of Operations" not in text or "Weighted average number of ordinary shares (in millions)" not in text:
            continue
        headers = re.search(r"Three months ended (?:Six|Nine|Twelve) months ended ((?:[A-Z][a-z]{2} \d{1,2}, ){4})\(Unaudited, ([$£€]), in millions, except per share data\) ((?:20\d\d ){4})",text)
        if not headers:
            continue
        years = headers[3].split()
        days = re.findall(r"([A-Z][a-z]{2} \d{1,2}),",headers[1])
        ends = [datetime.strptime(day+" "+year,"%b %d %Y").date() for day,year in zip(days,years,strict=True)]
        prior, end = ends[:2]
        if (ends[2:] != ends[:2] or not 357 <= (end-prior).days <= 373 or
                end.isoformat() != filing["periodEnd"] or not 0 <= (formation-end).days <= 125):
            continue
        recent = catalog["filings"]["recent"]
        spans = []
        for finish in (end,prior):
            starts = {date.fromisoformat(r) + timedelta(days=1) for r,d,f,n in
                      zip(recent["reportDate"], recent["filingDate"], recent["form"], recent["primaryDocument"],strict=True)
                      if r and f == "6-K" and n == filing["document"] and d < filing["filed"] and 80 <= (finish-date.fromisoformat(r)).days <= 100}
            if len(starts) == 1:
                spans.append((starts.pop(),finish))
        if len(spans) != 2:
            continue
        fields = {}
        for key, tag in {"revenue":"Total net sales","operating":"Income from operations","net":"Net income",
                         "eps":"Diluted net income per ordinary share","shares":"Diluted"}.items():
            matches = re.findall(r"\b"+tag+r" ("+r" ".join([AMOUNT]*4)+r")(?= [A-Za-z])",text)
            if len(matches) == 1:
                fields[key] = tuple(value(n) for n in matches[0].split()[1::-1])
        result = make_result(filing,filename,"reported-quarter-operating-statement-text",MONEY[headers[2]],spans,fields,1e6,0.01)
        if result:
            return result
    return None


def reported_quarter(filing, documents, formation, catalog):
    results = []
    for filename, raw in documents.items():
        doc = html.fromstring(raw)
        parsed = tabular(filing, filename, doc, date.fromisoformat(formation)) or flattened(
            filing, filename, doc, date.fromisoformat(formation), catalog)
        if parsed:
            results.append(parsed)
    if results and all(r["periods"] == results[0]["periods"] and r["shares"] == results[0]["shares"]
                       and r["currency"] == results[0]["currency"] and r["net"] == results[0]["net"] for r in results):
        return results[0]
    return None
