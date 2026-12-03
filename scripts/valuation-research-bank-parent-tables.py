"""Identify the dated holding-company capital disclosure in original SEC tables."""

from datetime import date
from decimal import Decimal
import re


MONTH = (r"January|February|March|April|May|June|July|August|September|October|November|December")
DATE = re.compile(rf"\b({MONTH})\s+(\d{{1,2}}),?\s+(20\d{{2}})\b", re.I)
THOUSANDS = re.compile(r"(?:in|\$)\s+thousands\b", re.I)
NUMERIC = re.compile(r"(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?\s*(%)?")
STANDARD = re.compile(r"(?:common equity tier (?:1|i|one)\b|cet\s*1\b)", re.I)
LEGACY = re.compile(r"tier (?:1|i) (?:risk.based capital|capital.*risk.weighted assets)", re.I)
ROLES = {"company", "consolidated", "consolidated company", "corporation", "holding company"}
ALIASES = {
    "EFSC": {"efsc"},
    "TBK": {"triumph bancorp inc"},
}


def normalized(text):
    name = re.sub(r"[^a-z0-9 ]", "", text.lower().replace("\xa0", " "))
    name = re.sub(r"\bcorp\b", "corporation", name)
    return " ".join(name.split())


def is_parent(label, ticker, entity_name):
    name = normalized(label)
    issuer = normalized(re.sub(r"\s*/[A-Z]+/$", "", entity_name))
    return name in ROLES or name.removesuffix(" consolidated") in ({issuer} | ALIASES.get(ticker, set()))


def days_in(text):
    return {date(int(year), (MONTH.split("|").index(month.title()) + 1), int(day)).isoformat()
            for month, day, year in DATE.findall(text)}


def intersection(first, second):
    return max(first[0], second[0]), min(first[1], second[1])


def contained(row, span):
    return [(left, right, value) for left, right, value in row if span[0] <= left < span[1]]


def numbers(row, span):
    return [(Decimal(match[0].replace(",", "").rstrip("%").strip()), bool(match[3]))
            for _, _, value in contained(row, span) if (match := NUMERIC.fullmatch(value))]


def amount_ratio(row, span, headers, *, implicit_percent=False):
    amount_columns = [(l, r) for l, r, label in contained(headers, span) if label.lower() == "amount"]
    ratio_columns = [(l, r) for l, r, label in contained(headers, span) if label.lower() == "ratio"]
    if len(amount_columns) == len(ratio_columns) == 1:
        amount, ratio = numbers(row, amount_columns[0]), numbers(row, ratio_columns[0])
        if len(amount) == len(ratio) == 1 and not amount[0][1]:
            return amount[0][0], ratio[0][0]
    entries = numbers(row, span)
    marks = any(value == "%" for left, _, value in row if span[0] <= left <= span[1])
    if len(entries) == 1 and (entries[0][1] or marks or implicit_percent):
        return None, entries[0][0]
    if len(entries) == 2 and (entries[1][1] or marks) and not entries[0][1]:
        return entries[0][0], entries[1][0]
    return None


def parent_capital(tables, ticker, entity_name, period, parent):
    """Read identified parent cells at the exact date, retaining source table and row positions."""
    measure = LEGACY if period.startswith("2014") else STANDARD
    candidates = []
    for number, table in enumerate(tables, 1):
        if not any(row and measure.match(row[0][2]) for row in table):
            continue
        actual, dated_columns, parent_columns, headers = [], [], [], []
        units = any(THOUSANDS.search(label) for row in table for _, _, label in row)
        current, section, basis = None, False, ""
        split_amounts = {}
        implicit_percent = any(re.search(r"capital ratios", label, re.I) for row in table for _, _, label in row)
        for index, row in enumerate(table, 1):
            if not row:
                continue
            first_left, _, label = row[0]
            date_cells = [(left, right, days) for left, right, value in row if (days := days_in(value))]
            if date_cells:
                current = None
                section, basis = False, ""
                split_amounts.clear()
                if first_left == 0 and date_cells[0][0] == 0:
                    dated_columns = []
                    section_days = date_cells[0][2]
                    current = next(iter(section_days)) if len(section_days) == 1 else None
                else:
                    dated_columns = [(left, right) for left, right, days in date_cells if days == {period}]
            actual_on_row = [(left, right) for left, right, value in row if value.lower() == "actual"]
            if actual_on_row:
                actual = actual_on_row
            if any(value.lower() in ("amount", "ratio") for _, _, value in row):
                headers = row
            roles = [(left, right, value) for left, right, value in row if is_parent(value, ticker, entity_name)]
            if any(left > 0 for left, _, _ in roles):
                parent_columns = [(left, right) for left, right, _ in roles if left > 0]
            if date_cells:
                continue

            # Group headings identify the reporting entity or measurement of subsequent rows.
            if len(row) == 1 and first_left == 0:
                if roles:
                    section = True
                elif measure.match(label):
                    basis = label
                else:
                    section, basis = False, ""
                continue
            if first_left != 0:
                continue
            spans = []
            if measure.match(label):
                if current == period:
                    spans = parent_columns or (actual if section else [])
                elif dated_columns:
                    spans = [overlap for entity in parent_columns for day in dated_columns
                             if (overlap := intersection(entity, day))[0] < overlap[1]]
            elif roles and basis:
                spans = actual if current == period else dated_columns
            for span in spans:
                if ticker == "SNV" and units and basis.lower() == "cet1 capital" and roles and span in dated_columns:
                    entries = numbers(row, span)
                    if len(entries) == 1 and not entries[0][1]:
                        split_amounts[span] = int(entries[0][0]), index
                found = amount_ratio(row, span, headers, implicit_percent=implicit_percent)
                if not found:
                    continue
                amount, ratio = found
                if not 0 < ratio < 100:
                    continue
                minimums = []
                if not units:
                    amount = None
                elif amount is not None and span in actual:
                    for left, right, title in headers:
                        if left >= span[1] and title.lower() == "amount":
                            ratio_end = next((end for start, end, word in headers
                                              if start >= right and word.lower() == "ratio"), right)
                            pair = amount_ratio(row, (left, ratio_end), headers)
                            if pair and pair[0] is not None and min(pair) > 0:
                                minimums.append((int(pair[0]), pair[1]))
                if amount is not None and (amount <= 0 or amount != int(amount)):
                    continue
                evidence = [{"table": number, "row": index, "displayed": " | ".join(cell[2] for cell in row)}]
                if amount is None and roles and "ratio" in basis.lower() and span in split_amounts:
                    amount, amount_row = split_amounts[span]
                    evidence.insert(0, {"table": number, "row": amount_row,
                                        "displayed": " | ".join(cell[2] for cell in table[amount_row - 1])})
                bounds = parent.ratio_bounds(amount, ratio) if amount else None
                excluded = []
                if bounds and minimums:
                    try:
                        lower, upper = intersection(bounds, parent.CREDIT.implied_rwa(minimums))
                        if lower >= upper:
                            raise ValueError("Minimum and actual denominator intervals do not overlap")
                        bounds = lower, upper
                    except ValueError:
                        excluded = [{"amountUsdThousands": value, "ratioPct": str(pct),
                                     "reason": "Published thresholds do not reconcile to the actual capital pair"}
                                    for value, pct in minimums]
                        minimums = []
                candidates.append({
                    "capitalUsdThousands": int(amount) if amount else None, "ratioPct": str(ratio),
                    "riskWeightedAssetsUsdThousands": None, "riskWeightedAssetsIntervalUsdThousands": (
                        [str(bounds[0].quantize(Decimal("0.0001"), rounding=parent.ROUND_FLOOR)),
                         str(bounds[1].quantize(Decimal("0.0001"), rounding=parent.ROUND_CEILING))]
                        if bounds else None),
                    "requirements": [{"amountUsdThousands": value, "ratioPct": str(pct)} for value, pct in minimums],
                    "disputedRequirements": excluded, "ratioPrecision": "nearest-published-decimal",
                    "evidence": evidence,
                })
    if not candidates:
        return None
    best = max(candidates, key=lambda candidate: (candidate["capitalUsdThousands"] is not None,
                                                  -parent.precision(Decimal(candidate["ratioPct"]))))
    amount = best["capitalUsdThousands"]
    ratio = Decimal(best["ratioPct"])
    for candidate in candidates:
        printed = Decimal(candidate["ratioPct"])
        finer, coarser = sorted((ratio, printed), key=parent.precision)
        if not parent.rounding_agrees(finer, coarser) or (
                candidate["capitalUsdThousands"] is not None and candidate["capitalUsdThousands"] != amount):
            return None
    return best
