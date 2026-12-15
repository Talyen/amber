"""Extract expressly labeled basic common earnings from dated filing tables."""

from decimal import Decimal
from html.parser import HTMLParser
import re


NUMBER = re.compile(r"(?P<minus>[-−]?)(?P<integer>\d{1,3}(?:,\d{3})+|\d+)(?P<fraction>\.\d+)?")
LABEL = re.compile(
    r"(?:numerator for basic(?: and diluted)? (?:earnings per share|eps)\s*[–\u2014:-]\s*)?"
    r"(?:net (?:income|earnings|loss)(?: \((?:loss|income)\))?|(?:distributed and undistributed )?earnings)"
    r" (?:applicable|available|attributable|allocated) to common (?:stockholders|shareholders|stock|shares)"
    r"(?:[ ,–\u2014-]+(?:for (?:computing )?)?basic(?: and diluted)?(?: (?:earnings per share|eps))?)?[:]?",
    re.I,
)
MONTHS = {name: index for index, name in enumerate(
    ("january", "february", "march", "april", "may", "june", "july", "august",
     "september", "october", "november", "december"), 1)}
DATE = re.compile(r"\b(" + "|".join(MONTHS) + r")\s+(\d{1,2})(?:\s*,?\s*((?:19|20)\d{2}))?\b", re.I)
PERIOD = re.compile(r"\b(?:(three|six|nine|twelve|3|6|9|12)[ -]+months?|(?:fiscal )?years?)\s+ended\b", re.I)
QUARTERS = {"three": 1, "3": 1, "six": 2, "6": 2, "nine": 3, "9": 3, "twelve": 4, "12": 4}
SCALE = re.compile(r"\b(?:dollars and shares|dollars|amounts|amounts and shares|\(dollars\))?\s*"
                   r"in (thousands|millions|whole dollars)\b", re.I)
SCALES = {"thousands": 1_000, "millions": 1_000_000, "whole dollars": 1}
ADJUSTED = re.compile(r"\b(?:non-gaap|adjusted earnings|pro forma|pro-forma|segment results)\b", re.I)
LATER_ALLOCATION = re.compile(
    r"\b(?:less|allocated|allocation)\b.*\b(?:preferred|participating|unvested)\b", re.I,
)


def clean(text):
    return " ".join(text.replace("\u200b", "").replace("\ufeff", "").split())


class FilingTables(HTMLParser):
    def __init__(self, raw):
        super().__init__()
        self.tables = []
        self.stack = []
        self.feed(raw.decode("utf-8", errors="replace"))
        self.close()

    def handle_starttag(self, tag, attrs):
        if tag == "table":
            self.stack.append({"rows": [], "row": None, "cell": None, "rectangular": True})
        if not self.stack:
            return
        table = self.stack[-1]
        if tag == "tr":
            table["row"] = []
            table["rows"].append(table["row"])
        elif tag in ("td", "th") and table["row"] is not None:
            attrs = dict(attrs)
            colspan, rowspan = attrs.get("colspan", "1"), attrs.get("rowspan", "1")
            if rowspan != "1" or not re.fullmatch(r"[1-9]\d{0,2}", colspan or ""):
                table["rectangular"] = False
                return
            table["cell"] = [int(colspan), []]
            table["row"].append(table["cell"])
        elif tag == "br" and table["cell"] is not None:
            table["cell"][1].append(" ")

    def handle_endtag(self, tag):
        if not self.stack:
            return
        table = self.stack[-1]
        if tag == "table":
            if table["rectangular"]:
                self.tables.append([cells(row) for row in table["rows"]])
            self.stack.pop()
        elif tag == "tr":
            table["row"] = table["cell"] = None
        elif tag in ("td", "th"):
            table["cell"] = None

    def handle_data(self, text):
        if self.stack and self.stack[-1]["cell"] is not None:
            self.stack[-1]["cell"][1].append(text)


def cells(row):
    position = 0
    result = []
    for span, parts in row:
        text = clean("".join(parts))
        if text:
            result.append((position, position + span, text))
        position += span
    return result


def number(cells_to_right, index):
    text = cells_to_right[index][2].replace("$", "").strip()
    if text in ("–", "\u2014", "-"):
        return Decimal(0), text
    if text.startswith("(") and not text.endswith(")"):
        if index + 1 == len(cells_to_right) or cells_to_right[index + 1][2] != ")":
            return None
        text += ")"
    parenthetical = text.startswith("(") and text.endswith(")")
    match = NUMBER.fullmatch(text[1:-1].strip() if parenthetical else text)
    if not match or (parenthetical and match["minus"]):
        return None
    return Decimal(text.replace(",", "").replace("−", "-").strip("() ")) * (-1 if parenthetical else 1), text


def column_period(rows, column):
    above = [text for row in rows for left, right, text in row if left <= column < right]
    years = {text for text in above if re.fullmatch(r"(?:19|20)\d{2}", text)}
    dates = {match.groups() for text in above if (match := DATE.search(text))}
    lengths = {QUARTERS.get((match[1] or "").lower(), 4) for text in above if (match := PERIOD.search(text))}
    if len(lengths) != 1 or len(dates) != 1:
        return None
    month, day, printed_year = dates.pop()
    if printed_year:
        years.add(printed_year)
    if len(years) != 1:
        return None
    return f"{years.pop()}-{MONTHS[month.lower()]:02d}-{int(day):02d}", lengths.pop()


def annual_numerator(table, index):
    nonempty = [line[0][2].lower().rstrip(":") for line in table if line]
    at = sum(bool(line) for line in table[:index])
    return (at > 0 and nonempty[at - 1:at + 3] ==
            ["numerator", "net income", "denominator", "basic earnings per common share - weighted average shares"]
            and "earnings per share available to common shareholders" in nonempty[at + 3:]
            and "basic" in nonempty[at + 3:])


def candidates(raw, wanted, incorporated_annual_end=None):
    results = []
    for ordinal, table in enumerate(FilingTables(raw).tables, 1):
        for index, row in enumerate(table):
            if len(row) < 2:
                continue
            label = row[0][2]
            sole_numerator = bool(incorporated_annual_end and label.lower() == "net income" and annual_numerator(table, index))
            if not sole_numerator and not LABEL.fullmatch(label):
                continue
            # A row in a diluted-only section cannot certify a basic numerator.
            before = table[:index]
            headings = [line[0][2] for line in before if len(line) == 1]
            basic = [line for line in headings if re.match(r"^(?:basic|diluted)\b", line, re.I)]
            if basic and re.match(r"^diluted\b", basic[-1], re.I):
                continue
            next_labels = [line[0][2] for line in table[index + 1:index + 12] if line]
            if any(ADJUSTED.search(text) for text in headings):
                continue
            if any(LATER_ALLOCATION.search(text) for text in next_labels):
                continue
            scales = {SCALES[match[1].lower()] for line in before for _, _, text in line
                      if (match := SCALE.search(text))}
            if len(scales) > 1:
                continue
            amounts = row[1:]
            for j, (column, _, _) in enumerate(amounts):
                period = column_period(before, column)
                if not period and sole_numerator:
                    printed_years = {text for line in before for left, right, text in line
                                     if left <= column < right and re.fullmatch(r"(?:19|20)\d{2}", text)}
                    if printed_years == {incorporated_annual_end[:4]}:
                        period = incorporated_annual_end, 4
                if period not in wanted:
                    continue
                parsed = number(amounts, j)
                if parsed is None:
                    continue
                value, printed = parsed
                results.append({"period": period, "amount": value, "printed": printed, "scale": next(iter(scales), None),
                                "table": ordinal, "row": index + 1, "column": column + 1, "label": label,
                                "soleReportedNumerator": sole_numerator})
    return results
