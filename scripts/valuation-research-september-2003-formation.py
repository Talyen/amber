"""Freeze the older-era forecasts from original SEC fund and issuer filings."""

import argparse
from calendar import monthrange
from datetime import date
from decimal import Decimal, ROUND_HALF_UP
import gzip
from html import unescape
import json
from pathlib import Path
import re
import runpy

from lxml import html

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research" / "valuation"
REGISTRATION = RESEARCH / "fair-value-september-2003-seven-year-registration.json"
EARLIER = runpy.run_path(str(ROOT / "scripts/valuation-research-september-2021-formation.py"))
POWER = EARLIER["POWER"]
PRICED = runpy.run_path(str(ROOT / "scripts/valuation-research-priced-growth.py"))
READ, HASH = POWER["parse"], POWER["digest"]
HEADING = re.compile(r"(?:statements? (?:of|for) (?:income|operations|earnings)|(?:income|earnings) statements?)", re.I)
MONEY = re.compile(r"(?:-?\d[\d,]*(?:\.\d+)?|\(-?\d[\d,]*(?:\.\d+)?\)|[-–—]+)")
ROW = re.compile(r"(?is)<tr\b[^>]*>(.*?)</tr>")
CELL = re.compile(r"(?is)<t[dh]\b[^>]*>(.*?)</t[dh]>")
YEAR = re.compile(r"(?<!\d)(200[0-3]|199[89])(?!\d)")
SHORT_DATE = re.compile(r"\b\d{1,2}/\d{1,2}/(0[0-3])(?!\d)")
FIELD = {
    "revenue": re.compile(r"(?:total )?(?:net )?(?:operating )?(?:revenues?|sales)(?: to customers| and other operating revenue|, net)?"),
    "operatingIncome": re.compile(r"(?:income|earnings|profit)(?: \(loss\))? from operations|operating (?:income|profit|earnings)(?: \(loss\))?"),
    "netIncome": re.compile(r"net (?:income|earnings)(?:[/ ]?\(loss\))?"),
}
MODEL_NAMES = {
    "fixed8": "fixed8", "fixed10": "fixed10", "pricedGrowth": "growthHurdle",
    "revenueOnly": "revenueExpansion", "revenueAndMargins": "earningsExpansion",
}


def clean(raw):
    return " ".join(unescape(re.sub(r"<[^>]+>", " ", raw)).split())


def name_key(name):
    text = re.sub(r"\(the\)|\(class ([ab])\)|/[1-9]/", lambda m: m[1] or "", name.casefold())
    return re.sub(r"[^a-z0-9]", "", text)


def fund_price(shares, value):
    return (Decimal(value) / Decimal(shares)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


def spy_positions(path, year):
    document = path.read_text(encoding="latin-1")
    heading = rf"SPDR Trust.*?<BR>Schedule of Investments<BR>September 30, {year}<BR>"
    m = re.search(heading, document, re.I)
    assert m, path
    body = re.split(r"total (?:portfolio )?investments", document[m.end():], maxsplit=1, flags=re.I)[0]
    rows = []
    for row in ROW.findall(body):
        cells = [c for c in map(clean, CELL.findall(row)) if c and c != "$"]
        if len(cells) == 3 and all(re.fullmatch(r"[\d,]+", v) for v in cells[1:]):
            rows.append((cells[0], *(int(v.replace(",", "")) for v in cells[1:])))
    assert 450 <= len(rows) <= 510, len(rows)
    return rows


def ivv_positions(path, year):
    document = path.read_text(encoding="latin-1")
    heading = rf"SCHEDULE OF INVESTMENTS \(Unaudited\)\s+iSHARES S&P 500 INDEX FUND\s+September 30, {year}"
    start = re.search(heading, document, re.I)
    assert start, path
    positions = re.split(r"(?m)^TOTAL COMMON STOCKS", document[start.end():], maxsplit=1)[0]
    entries = {}
    records = re.finditer(r"(?m)^([^\n]+?)[ \t]{2,}([\d,]+)[ \t]+\$?[ \t]*([\d,]+)[ \t]*$", positions)
    for record in records:
        name, shares, value = record.groups()
        if name.startswith(" "):
            name = positions[:record.start()].rstrip("\n").rsplit("\n", 1)[-1] + " " + name.strip()
        key = name_key(name)
        item = fund_price(int(shares.replace(",", "")), int(value.replace(",", "")))
        assert key not in entries or item == entries[key], name
        entries[key] = item
    assert 450 <= len(entries) <= 510, len(entries)
    return entries


def amount(token):
    token = token.replace("$", "").strip()
    if not MONEY.fullmatch(token):
        return None
    if token.strip("-–—") == "":
        return 0
    value = Decimal(token.replace(",", "").strip("()"))
    return -abs(value) if token.startswith("(") else value


def cells_for_rows(rows):
    for row in rows:
        cleaned = []
        for cell in row:
            if not cell or cell in {"$", "%"}:
                continue
            if cell == ")" and cleaned and cleaned[-1].startswith("("):
                cleaned[-1] += cell
            else:
                cleaned.append(cell)
        if cleaned:
            yield cleaned


def tables(payload):
    if re.search(r"(?i)<td\b", payload):
        dom = html.fromstring(payload)
        for i, table in enumerate(dom.xpath("//table[not(.//table)]")):
            nearby = " ".join(" ".join(table.xpath("preceding::text()[position() <= 85]")).split())[-1250:]
            caption = " ".join(node.text_content() for node in table.xpath("./caption"))
            rows = []
            for row in table.xpath("./tr|./tbody/tr"):
                cells = [" ".join(c.text_content().split()) for c in row.xpath("./td|./th")]
                rows.append(cells)
            yield i, nearby + " " + caption, list(cells_for_rows(rows))
    else:
        for i, match in enumerate(re.finditer(r"(?is)<table\b[^>]*>(.*?)</table>", payload)):
            nearby = clean(payload[max(0, match.start() - 950):match.start()])
            rows = []
            for line in match[1].splitlines():
                line = re.sub(r"<[^>]+>", "", line)
                cells = re.split(r"\s{2,}", line.strip())
                cells = [re.sub(r"^\$\s*", "", c) for c in cells]
                rows.append([c for c in cells if c])
            yield i, nearby, list(cells_for_rows(rows))


def plain_statements(payload):
    for line_no, m in enumerate(re.finditer(r"(?im)^.*" + HEADING.pattern + r".*$", payload), 1):
        body = payload[m.start():].splitlines()[:50]
        text = " ".join(" ".join(body[:8]).split())
        if not re.search(r"millions|thousands|billions", text, re.I):
            continue
        cells = [[re.sub(r"^\$\s*", "", cell) for cell in re.split(r"\s{2,}", line.strip()) if cell]
                 for line in body]
        yield f"plain-statement-{line_no}", text, list(cells_for_rows(cells))


def period(year_end, fiscal_months):
    # Old SEC reports usually identify the ending date and span. An exact
    # first day is unavailable, so use the preceding calendar-quarter end.
    months = year_end.year * 12 + year_end.month - 1 - fiscal_months
    year, month = divmod(months, 12)
    before = date(year, month + 1, min(year_end.day, monthrange(year, month + 1)[1]))
    return {"end": year_end.isoformat(), "days": (year_end - before).days}


def statement(payload, end, months, *, pre_1998=False, early_layout=False):
    fallback = None
    fields = FIELD
    if end.year > 2003:
        fields = {**FIELD, "operatingIncome": re.compile(FIELD["operatingIncome"].pattern + r"|operating loss|loss from operations")}
    source = list(tables(payload))
    if pre_1998 or early_layout:
        source.extend(plain_statements(payload))
    for i, nearby, rows in source:
        if early_layout:
            rows = [[re.sub(r"\s*(?:\.{2,}|={2,})\s*$", "", x) for x in row] for row in rows]
        context = " ".join(" ".join(r) for r in rows[:7])
        identified = HEADING.search(context + " " + nearby)
        if not identified and not any(
            fields["operatingIncome"].fullmatch(row[0].casefold()) for row in rows
        ):
            continue
        if re.search(r"pro forma|statements? of cash flows", context, re.I):
            continue
        if months == 3 and not re.search(r"three[- ]months|(?:first|second|third) quarter|(?:12|13|14) weeks|quarter ended", context, re.I):
            continue
        if months == 3 and re.match(r"\s*(?:six|nine) months", context, re.I):
            continue
        endings = []
        for row in rows[:12]:
            dated = SHORT_DATE.sub(r"20\1", " ".join(row))
            if pre_1998:
                dated = re.sub(r"\b\d{1,2}/\d{1,2}/(9[0-9])(?!\d)", r"19\1", dated)
            if end.year > 2003:
                dated = re.sub(r"\b\d{1,2}/\d{1,2}/(0\d)(?!\d)", r"20\1", dated)
                year_match = re.compile(r"(?<!\d)200\d(?!\d)")
            else:
                year_match = re.compile(r"(?<!\d)199\d(?!\d)") if pre_1998 else YEAR
            y = [int(v) for v in year_match.findall(dated)]
            if end.year in y and end.year - 1 in y:
                endings = y
                break
        if not endings:
            continue
        m = re.search(r"\b(?:in\s+(millions|thousands|billions)|(millions|thousands|billions) of dollars|\((millions|thousands|billions)[,)])", context + " " + nearby[-370:], re.I)
        if not m:
            continue
        unit = {"thousands": 1000, "millions": 1_000_000, "billions": 1_000_000_000}[next(v for v in m.groups() if v).lower()]
        evidence = {}
        for key, pattern in fields.items():
            options = []
            for row_index, row in enumerate(rows):
                label = re.sub(r"\s*\([a-z0-9]{1,2}\)$|[.:]+$", "", row[0].lower()).strip()
                if re.fullmatch(r"\(note \d+\)", label) and row_index:
                    label = rows[row_index - 1][0].casefold()
                if not pattern.fullmatch(label):
                    continue
                values = [amount(v) for v in row[1:]]
                if len(values) == 2 * len(endings) and re.search(r"percent\s+to\s+sales|percent.{0,30}percent", context, re.I):
                    values = values[::2]
                if len(values) != len(endings) or any(v is None for v in values):
                    continue
                try:
                    pair = tuple(int(values[endings.index(y)] * unit) for y in (end.year, end.year - 1))
                except ValueError:
                    continue
                options.append((not label.startswith("total "), pair, row[0]))
                if key == "netIncome":
                    break
            if options:
                preferred = min(v[0] for v in options)
                kept = [(pair, label) for priority, pair, label in options if preferred == priority]
                if len({pair for pair, _ in kept}) == 1:
                    evidence[key] = kept[0]
        if "netIncome" in evidence and "revenue" in evidence and min(evidence["revenue"][0]) > 0:
            if identified:
                return i, evidence
            if fallback is None:
                fallback = (i, evidence)
    return fallback


def checked_filing(path, row, day, *, allow_prior_filed_date=False):
    raw = gzip.decompress(path.read_bytes())
    report = raw.decode("latin-1")
    header, body = report.split("</SEC-HEADER>", 1)
    def field(regex):
        m = re.search(regex, header)
        assert m, (row["name"], regex)
        return m[1]
    assert field(r"CENTRAL INDEX KEY:\s*(\d+)").zfill(10) == row["cik"]
    assert field(r"CONFORMED SUBMISSION TYPE:\s*(\S+)") == row["form"]
    assert field(r"ACCESSION NUMBER:\s*(\S+)") == Path(row["url"]).stem
    filed = field(r"FILED AS OF DATE:\s*(\d{8})")
    assert filed == row["filed"].replace("-", "")
    match = re.search(r"<ACCEPTANCE-DATETIME>(\d{14})", header)
    if match is None:
        assert allow_prior_filed_date and row["filed"] < day, (row["name"], "missing acceptance timestamp")
        accepted = None
    else:
        accepted = match[1]
        assert accepted <= day.replace("-", "") + "160000"
    end = date.fromisoformat(re.sub(r"(\d{4})(\d\d)(\d\d)", r"\1-\2-\3", field(r"CONFORMED PERIOD OF REPORT:\s*(\d{8})")))
    sic = int(field(r"STANDARD INDUSTRIAL CLASSIFICATION:[^\n]+\[(\d+)\]"))
    data = None
    for doc in re.findall(r"(?is)<document>(.*?)</document>", body):
        kind = re.search(r"<TYPE>(\S+)", doc)
        if kind and (kind[1] == row["form"] or kind[1].startswith("EX-13")):
            data = statement(doc.split("<TEXT>", 1)[1].split("</TEXT>", 1)[0], end, 12 if row["form"] == "10-K" else 3)
            if data is not None:
                data = (kind[1], *data)
                break
    return sic, end, accepted, data, HASH(raw)


def freeze(directory):
    registration = READ(REGISTRATION)
    day = registration["formation"]
    history = RESEARCH / "history.json"
    assert HASH(history.read_bytes()) == registration["historySha256"]
    for reservation in READ(history)["reservations"].values():
        if reservation["status"] != "spent":
            assert max(registration["terminalSessions"].values()) < reservation["from"] or day > reservation["through"]
    files = {}
    for name, source in registration["sources"].items():
        path = directory / source["file"]
        assert HASH(path.read_bytes()) == source["sha256"]
        files[name] = path
    spy = sorted(spy_positions(files["SPY"], day[:4]), key=lambda r: -r[2])[:30]
    ivv = ivv_positions(files["IVV"], day[:4])
    aliases = {"johnsonjohnsoncompany": "johnsonjohnson", "wellsfargoco": "wellsfargocompany",
               "viacominc": "viacomincclassb", "unitedparcelserviceincb": "unitedparcelserviceincclassb",
               "comcastcorpa": "comcastcorpclassa"}
    screen_path = RESEARCH / "fair-value-priced-growth-score.json"
    assert HASH(screen_path.read_bytes()) == registration["pricedGrowthSha256"]
    screen = READ(screen_path)["models"]
    power_terms = READ(RESEARCH / "fair-value-earnings-power-registration.json")["model"]
    included, excluded = [], []
    candidates = registration["candidates"]
    filing_rows = [checked_filing(directory / "filings" / (r["cik"] + ".txt.gz"), r, day) for r in candidates]
    routes = EARLIER["route_companies"]([{"sic": filed[0], "businessFacts": {}} for filed in filing_rows])
    for row, mark, filed, route in zip(candidates, spy, filing_rows, routes, strict=True):
        assert mark == (row["name"], row["shares"], row["value"])
        nominal = fund_price(*mark[1:])
        key = name_key(mark[0])
        sic, end, accepted, data, digest = filed
        info = {"issuerId": row["cik"], "ticker": row["ticker"], "name": row["name"],
                "formationClose": float(nominal), "spyHoldingValue": mark[2], "sic": sic, "route": route,
                "filing": {"url": row["url"], "sha256": digest, "acceptedEastern": accepted, "periodEnd": end.isoformat()}}
        second = ivv.get(aliases.get(key, key))
        if second != nominal:
            excluded.append({**info, "reason": "formation-mark-unconfirmed", "ivvClose": str(second)})
        elif route["route"] != "operating":
            excluded.append({**info, "reason": "outside-operating-model"})
        elif data is None:
            excluded.append({**info, "reason": "reconciled-income-statement-unavailable"})
        elif data[2]["netIncome"][0][0] <= 0:
            excluded.append({**info, "reason": "reported-current-loss"})
        else:
            kind, table, evidence = data
            info["statement"] = {"documentType": kind, "table": table, "rows": evidence}
            if "operatingIncome" in evidence:
                if evidence["operatingIncome"][0][0] <= 0:
                    excluded.append({**info, "reason": "reported-operating-loss"})
                    continue
                periods = [end, end.replace(year=end.year - 1)]
                info["facts"] = {
                    term: {**period(periods[i], 12 if row["form"] == "10-K" else 3),
                           **{k: evidence[k][0][i] for k in ("revenue", "operatingIncome")}}
                    for i, term in enumerate(("current", "prior"))
                }
            else:
                info["facts"] = None
            info["signals"] = POWER["signals"](info["facts"], power_terms)
            included.append(info)
    center = POWER["weighted_center"]([{**row, "marketCap": row["spyHoldingValue"]} for row in included])
    inputs = PRICED["formation_rows"](included, center, "spyHoldingValue", power_terms["marginFloor"])
    for row, inputs_row in zip(included, inputs, strict=True):
        assert row["issuerId"] == inputs_row["issuerId"]
        row["forecasts"] = {}
        for h in POWER["HORIZONS"]:
            values = {}
            for name, model in MODEL_NAMES.items():
                setting = screen[model]
                terms = PRICED["Terms"](*(setting[key] for key in PRICED["Terms"]._fields))
                scale = PRICED["factor"](inputs_row, h, terms, setting["approach"])
                values[name] = row["formationClose"] * (1 + setting["assumedAnnualGrowth"]) ** h * scale
            row["forecasts"][str(h)] = values
    return {"role": registration["role"], "formation": day, "registrationSha256": HASH(REGISTRATION.read_bytes()),
            "included": included, "excluded": excluded, "center": center, "terminalSessions": registration["terminalSessions"]}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("formation_sources", type=Path)
    print(json.dumps(freeze(cli.parse_args().formation_sources), indent=2))
