"""Read dated tangible-equity reconciliations and consolidated asset rows."""

from datetime import date
import re


TANGIBLE = re.compile(r"(?:total )?(?:period.end )?tangible (?:common )?(?:(?:share|stock)holders'? )?equity(?: capital)?$")
COMMON_EQUITY = re.compile(r"(?:total )?(?:common (?:book value|equity|(?:(?:share|stock)holders'? equity))|"
                           r"(?:(?:share|stock)holders'?|members') equity(?: attributable to common (?:share|stock)holders)?)$")
ASSETS_TOTAL = re.compile(r"total assets$")
ASSETS_CLOSE = re.compile(r"total liabilities and (?:total )?(?:(?:share|stock)holders'? )?equity$")
PREFERRED = re.compile(r"(?:total )?(?:perpetual )?preferred (?:stock|equity)(?: at carrying value)?$")
MINORITY = re.compile(r"noncontrolling (?:interest|interests)(?: in subsidiaries)?$")
GOODWILL = re.compile(r"goodwill(?:,? net)?$")
OTHER = re.compile(r"(?:total )?(?:all )?(?:other |identifiable |remaining |acquired |amortizing |amortizable |finite.lived )?"
                   r"(?:intangibles|intangible assets)(?:,? net| excluding goodwill)?$")
COMBINED = re.compile(r"goodwill and (?:(?:other|identifiable|core deposit) )?intangibles?(?: assets)?(?:,? net)?$")
NARROW = re.compile(r"(?:other )?(?:core deposit|customer relationship|customer list|contract.based|"
                    r"trade name|trademark|naming rights)[^\n]{0,45}(?:intangibles?|assets?|, net|rights?)$")
SERVICING = re.compile(r"(?:mortgage |loan |other )?servicing (?:rights?|assets?)(?:,? net)?$")
INCLUDES_SERVICING = re.compile(
    r"\btangible (?:common )?(?:(?:share|stock)holders'? )?(?:equity|book value)\b"
    r"[^.!?]{0,200}\b(?:includes?|including|retains?) mortgage servicing (?:rights|assets)\b|"
    r"\b(?:other intangible assets|other intangibles)\s*\(excluding mortgage servicing (?:assets|rights)\)",
    re.I,
)


def label(text):
    text = re.sub(r"\s*\((?:[a-z0-9]{1,3}|non.gaap)\)\s*$", "", text.replace("’", "'").lower()).strip()
    return re.sub(r"^(?:less|deduct):?\s+", "", text).rstrip(":")


def asset_kind(text):
    name = label(text)
    for kind, pattern in (("preferred", PREFERRED), ("minority", MINORITY), ("combined", COMBINED), ("goodwill", GOODWILL),
                          ("other", OTHER), ("specific", NARROW), ("servicing", SERVICING)):
        if pattern.fullmatch(name):
            return kind
    return None


def dated_column(parser, rows, column, end):
    above = [text for line in rows for left, right, text in line if left <= column < right]
    dates = {match.groups() for text in above if (match := parser.DATE.search(text))}
    years = {text for text in above if re.fullmatch(r"(?:19|20)\d{2}", text)}
    if len(dates) != 1:
        return False
    month, day, year = dates.pop()
    if year:
        years.add(year)
    if len(years) != 1:
        return False
    try:
        return date(int(years.pop()), parser.MONTHS[month.lower()], int(day)).isoformat() == end
    except ValueError:
        return False


def figures(parser, row, column=None):
    numeric = row[1:]
    for index, (left, right, _) in enumerate(numeric):
        if column is None or left <= column < right:
            parsed = parser.number(numeric, index)
            if parsed is not None:
                yield left, parsed[0], parsed[1]


def anchored_amount(parser, row, column):
    exact = list(figures(parser, row, column))
    return exact[0] if len(exact) == 1 else None


def scales(parser, table, first):
    found = {parser.SCALES[match[1].lower()] for row in table[:first] for _, _, text in row
             if (match := parser.SCALE.search(text))}
    return list(found) if found else [1, 1_000, 1_000_000]


def reported(parser, table, first, last, end, common_book):
    result = []
    for column, gross, printed in figures(parser, table[first]):
        if not dated_column(parser, table[:first], column, end):
            continue
        final = anchored_amount(parser, table[last], column)
        if final is None or final[1] <= 0:
            continue
        adjustments = []
        for row in table[first + 1:last]:
            if not row:
                continue
            value = anchored_amount(parser, row, column)
            kind = asset_kind(row[0][2])
            if value is None or kind is None:
                break
            adjustments.append((kind, abs(value[1]), value[2], row[0][2]))
        else:
            if not any(item[0] in ("goodwill", "combined", "other", "specific") for item in adjustments):
                continue
            for scale in scales(parser, table, first):
                equity_adjustment = sum(value for kind, value, _, _ in adjustments if kind in ("preferred", "minority"))
                if (gross - equity_adjustment) * scale != common_book or gross - sum(x[1] for x in adjustments) != final[1]:
                    continue
                result.append({"scale": scale, "column": column + 1, "openingEquityLabel": table[first][0][2],
                               "openingEquityPrinted": printed, "tangibleLabel": table[last][0][2], "tangiblePrinted": final[2],
                               "reported": int(final[1] * scale), "deductions": [
                                   {"kind": kind, "amount": int(amount * scale), "printed": value, "label": name}
                                   for kind, amount, value, name in adjustments]})
    return result


def balance_deductions(parser, table, end, assets):
    """Use full consolidated asset presentation with explicit and complete intangible lines."""
    if not assets:
        return []
    total = next((i for i, row in enumerate(table) if row and ASSETS_TOTAL.fullmatch(label(row[0][2]))), None)
    if total is None:
        return []
    closing = [row for row in table[total + 1:] if row and ASSETS_CLOSE.fullmatch(label(row[0][2]))]
    if len(closing) != 1:
        return []
    result = []
    for column, balance, _ in figures(parser, table[total]):
        equal_assets = anchored_amount(parser, closing[0], column)
        if equal_assets is None or equal_assets[1] != balance or not dated_column(parser, table[:total], column, end):
            continue
        for scale in scales(parser, table, total):
            if balance * scale != assets:
                continue
            rows = []
            for row in table[:total]:
                if not row:
                    continue
                kind = asset_kind(row[0][2])
                cell = anchored_amount(parser, row, column)
                if kind and cell is not None and cell[1] >= 0:
                    rows.append({"kind": kind, "amount": int(cell[1] * scale), "printed": cell[2], "label": row[0][2]})
            kinds = [row["kind"] for row in rows]
            broad_aggregate = [row for row in rows if row["kind"] == "combined" and "core deposit" not in row["label"].lower()]
            complete = (len(broad_aggregate) == kinds.count("combined") == 1 and set(kinds) <= {"combined", "servicing"}) or (
                kinds.count("goodwill") == kinds.count("other") == 1 and set(kinds) <= {"goodwill", "other", "servicing"}
            )
            if complete or "servicing" in kinds:
                result.append({"scale": scale, "column": column + 1, "anchoredTotalAssets": int(assets), "deductions": rows,
                               "completeIntangiblePresentation": complete})
    return result


def inspect(parser, raw, end, common_book, assets):
    reconciliations, balance = [], []
    for table_index, table in enumerate(parser.FilingTables(raw).tables, 1):
        start = None
        for index, row in enumerate(table):
            if not row:
                continue
            name = label(row[0][2])
            if COMMON_EQUITY.fullmatch(name):
                start = index
            elif TANGIBLE.fullmatch(name) and start is not None and 1 < index - start <= 14:
                reconciliations.extend({"table": table_index, "row": index + 1, **line}
                                       for line in reported(parser, table, start, index, end, common_book))
        balance.extend({"table": table_index, **line} for line in balance_deductions(parser, table, end, assets))
    return reconciliations, balance
