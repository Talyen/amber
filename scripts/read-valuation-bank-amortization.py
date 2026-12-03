"""Read exact-period amortization scope and issuer-reported income reconciliations."""

import re


CLASS = (r"(?:core deposit intangible assets?|core deposit intangibles?|customer relationship intangible assets?|"
         r"customer relationship intangibles?|customer list intangibles?|customer lists?|trade names?|"
         r"trade name intangibles?|contract.based intangibles?|naming rights)")
CLASS_LIST = CLASS + r"(?:\s*(?:,\s*(?:and\s+)?|and\s+)" + CLASS + r")*"
OTHER_SCOPE = re.compile(
    r"\b(?:other|identifiable|finite.lived) intangible assets\s*(?:,\s*)?"
    r"(?:consist(?:ed|s|ing)? of|(?:are |were )?(?:comprised|composed) of)\s+(?:both\s+)?"
    + CLASS_LIST + r"(?=\s*(?:[.;,]|and (?:are|were)\b))", re.I,
)
TOTAL_SCOPE = re.compile(
    r"\b(?:total )?(?:intangible amortization expense|amortization (?:expense )?(?:of|on) (?:other )?intangible assets)"
    r",? (?:which )?(?:consists? of|includes? amortization (?:expense )?(?:of|for))\s+(?:both\s+)?"
    + CLASS_LIST + r"(?=\s*(?:[.;,]|for the\b))", re.I,
)
SERVICING_MIX = re.compile(
    r"\b(?:other intangible assets|intangible amortization|amortization of intangible assets|amortized intangible assets)"
    r"\b[^.;]{0,185}\b(?:includes?|including|consists? of|consisting of)\b[^.;]{0,185}"
    r"\b(?:mortgage(?: loan)? servicing (?:rights|assets)|msrs)\b", re.I,
)
SERVICING = re.compile(r"\b(?:(?:mortgage |mortgage loan |loan )?servicing (?:rights|assets)|msrs)\b", re.I)
GROSS_WORDS = r"(?:intangible(?: assets?|s)? amortization(?: expense)?|amortization(?: expense)? of (?:other )?(?:intangible assets|intangibles))"
GROSS = re.compile(r"(?:total )?" + GROSS_WORDS + "$", re.I)
NET = re.compile(GROSS_WORDS + r"\s*[, (]+(?:net of tax(?: effect)?|after tax)\)?$", re.I)
TAX = re.compile(r"(?:income )?tax (?:effect|impact|benefit) (?:of|on|from) (?:the )?(?:" + GROSS_WORDS +
                 r"|adjustments? noted above)$", re.I)
INCOME = re.compile(r"net (?:income|loss)(?: \(loss\))?(?: (?:available|applicable|attributable) to common (?:share|stock)holders)?$", re.I)
ADJUSTED = re.compile(
    r"(?:tangible net (?:income|loss)(?: \(loss\))?(?: available to common (?:share|stock)holders)?|"
    r"net income (?:adjusted for intangible amortization|before amortization of intangibles))$", re.I,
)


def normalize(text):
    text = re.sub(r"(?:\s*\((?:[a-z0-9]{1,3}|gaap(?: basis)?|non.gaap)\))+\s*$", "", text, flags=re.I).strip()
    return re.sub(r"^(?:plus|add|less|deduct|exclude)\s*:?\s*", "", text, flags=re.I)


def scope_note(blocks):
    for block in blocks:
        if SERVICING_MIX.search(block):
            return None
    for block in blocks:
        if match := TOTAL_SCOPE.search(block) or OTHER_SCOPE.search(block):
            return {"basis": "filed-nonservicing-intangible-class-disclosure", "excerpt": match[0]}
    return None


def matching_period(parser, table, column, period):
    exact = parser.column_period(table, column)
    if exact:
        return exact == period
    above = [text for row in table for left, right, text in row if left <= column < right]
    return not any(parser.PERIOD.search(text) for text in above) and parser.column_period(
        [[(column, column + 1, " ".join(above))], *table], column,
    ) == period


def amount(parser, row, column, stop):
    selected = [parsed[0] for index, (left, right, _) in enumerate(row[1:])
                if left < stop and column < right and (parsed := parser.number(row[1:], index)) is not None]
    return selected[0] if len(selected) == 1 else None


def annual_column(parser, headers, column, period, annual_end):
    if period != (annual_end, 4):
        return False
    labels = [text for row in headers for _, _, text in row]
    if any(parser.PERIOD.search(text) or parser.DATE.search(text) for text in labels):
        return False
    year = period[0][:4]
    years = [{text for _, _, text in row if re.fullmatch(r"(?:19|20)\d{2}", text)} for row in headers]
    return any(year in group and len(group) >= 2 for group in years) and any(
        left <= column < right and text == year for row in headers for left, right, text in row
    ) and any(re.search(r"return on average tangible|tangible net income", text, re.I) for text in labels)


def inspect(source, raw, periods, annual_end=None):
    parser = source.TABLES
    blocks = source.NOTES.visible_blocks(raw)
    note = scope_note(blocks)
    has_servicing = any(SERVICING.search(block) for block in blocks)
    all_candidates = {period: {"gross": [], "net": [], "subtotal": []} for period in periods}
    for ordinal, raw_table in enumerate(parser.FilingTables(raw).tables, 1):
        table = [row for row in raw_table if row]
        labels = [normalize(row[0][2]) for row in table]
        for i, label in enumerate(labels):
            matches_gross, matches_net = GROSS.fullmatch(label), NET.fullmatch(label)
            if not matches_gross and not matches_net:
                continue
            tax_row = matches_gross and i + 2 < len(labels) and TAX.fullmatch(labels[i + 1])
            amounts = table[i][1:]
            headers = table[:i]
            for j, (column, stop, _) in enumerate(amounts):
                cell = parser.number(amounts, j)
                if cell is None or cell[0] < 0:
                    continue
                dated = next((value for value in periods if matching_period(parser, headers, column, value)), None)
                year_only = dated is None and bool(tax_row and annual_end)
                if year_only:
                    dated = next((value for value in periods if annual_column(parser, headers, column, value, annual_end)), None)
                if not dated:
                    continue
                scale = {parser.SCALES[match[1].lower()] for row in headers for _, _, text in row if (match := parser.SCALE.search(text))}
                if len(scale) > 1:
                    continue
                value, printed = cell
                evidence = {"table": ordinal, "column": column + 1, "label": table[i][0][2],
                            "printed": printed, "value": value, "scale": next(iter(scale), None), "yearOnlyHeader": year_only}
                candidates = all_candidates[dated]
                if matches_gross and not year_only:
                    candidates["gross"].append(evidence)
                    start = next((k for k in range(i - 1, max(-1, i - 7), -1)
                                  if re.fullmatch(r"amortization expense for:", labels[k], re.I)), None)
                    if start is not None and start < i - 1:
                        names = labels[start + 1:i]
                        parts = [amount(parser, row, column, stop) for row in table[start + 1:i]]
                        if (all(re.fullmatch(CLASS, name, re.I) for name in names) and
                                len({name.lower() for name in names}) == len(names) and
                                all(part is not None and part >= 0 for part in parts) and sum(parts) == value):
                            candidates["subtotal"].append({**evidence, "classes": dict(zip(names, map(str, parts)))})
                closing = i + 2 if tax_row else i + 1
                if not (matches_net or tax_row) or i < 1 or closing >= len(labels):
                    continue
                if not INCOME.fullmatch(labels[i - 1]) or not ADJUSTED.fullmatch(labels[closing]):
                    continue
                opening, final = (amount(parser, table[k], column, stop) for k in (i - 1, closing))
                tax = amount(parser, table[i + 1], column, stop) if tax_row else None
                if tax_row and (tax is None or abs(tax) > value):
                    continue
                addback = value - abs(tax) if tax_row else value
                if opening is not None and final is not None and opening + addback == final:
                    candidates["net"].append({**evidence, "net": addback, "opening": opening, "closing": final,
                                              "taxOffset": abs(tax) if tax_row else None, "openingLabel": table[i - 1][0][2],
                                              "closingLabel": table[closing][0][2]})
    return note, has_servicing, all_candidates
