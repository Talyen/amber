"""Read parent common equity from the dated face of an original bank balance sheet."""

from collections import Counter
from datetime import date
import re


PARENT = re.compile(r"(?:total )?(?:(?:[a-z0-9&.'-]+ ){1,8})?(?:stock|share)holders'? equity$")
COMMON = re.compile(r"(?:total )?common (?:(?:stock|share)holders'? )?equity(?: - gaap basis)?$")
NAMED_COMMON = re.compile(r"[a-z][a-z0-9.'-]*(?: [a-z][a-z0-9.'-]*)? common (?:stock|share)holders'? equity$")
COMBINED = "total equity"
ASSETS = re.compile(r"total assets$")
WHOLE = re.compile(r"total liabilities(?:,| and) (?:.* and )?(?:(?:share|stock)holders'? )?equity$")
LIABILITIES = re.compile(r"total liabilities$")
PREFERRED = re.compile(
    r"^(?:(?:series [a-z][a-z0-9-]*|[\d.]+%|non[- ]?cumulative|cumulative|perpetual|convertible) )*"
    r"preferred (?:(?:stock|shares?|equity)(?:\b|$)|(?:stock|share)holders'? equity\b)"
)
CONDITIONAL = re.compile(r"temporary equity|mezzanine equity|mandatorily redeemable|redeemable (?:noncontrolling|preferred)")
NO_PREFERRED_ISSUED = re.compile(r"none (?:issued|outstanding)|no (?:shares )?(?:issued|outstanding)|not issued|unissued")
COMMON_STOCK = re.compile(r"^common (?:stock|shares?)(?:\b|$)")
CAPITAL = re.compile(r"^(?:(?:additional )?paid[- ]in capital|capital surplus|legal surplus|surplus)(?:\b|$)")
RETAINED = re.compile(r"^(?:retained earnings|accumulated deficit|undivided profits)(?:\b|$)")
COMPREHENSIVE = re.compile(r"^accumulated other comprehensive(?:\b|$)")
TREASURY = re.compile(r"^(?:common stock in treasury|treasury stock|treasury shares)(?:\b|$)")
EMPLOYEE = re.compile(r"^(?:(?:unearned|unallocated) (?:employee stock ownership plan|esop)|deferred compensation$)(?:\b|$)")
MINORITY = re.compile(r"^(?:total )?(?:non[- ]?controlling (?:interests?|equity)|minority interests?)(?:\b|$)")
TEMPORARY_MINORITY = re.compile(r"redeemable non[- ]?controlling interests?$")
PREFERRED_ISSUANCE = re.compile(r"^preferred stock issuance costs?(?:\b|$)")
ISSUED = re.compile(
    r"^(?:issued\b|\$[\d.]+ par value\b|series [a-z][a-z0-9-]*\s*[(;–-]"
    r"|[\d,]+(?:, [\d,]+)*(?: and [\d,]+)? shares (?:of series [a-z] )?(?:issued|outstanding)\b)"
)
NON_EQUITY_HEADING = re.compile(r"^(?:commitments and contingencies|liabilities and (?:share|stock)holders'? equity)")
PREFERRED_FACTS = (
    "PreferredStockIncludingAdditionalPaidInCapital",
    "PreferredStockCarryingValue",
    "PreferredStockValue",
    "PreferredStockValueOutstanding",
    "AdditionalPaidInCapitalPreferredStock",
    "RedeemablePreferredStockCarryingAmount",
    "PreferredStockSharesIssued",
    "PreferredStockSharesOutstanding",
)
GAAP = re.compile(r"\s*\((?:u\.s\. )?gaap\)$")
TCE = re.compile(r"^(?:total )?tangible (?:(?:common |(?:share|stock)holders'? )+)?equity(?:, excluding (?:aoci|unrealized gains / losses))?$")
ACCUMULATED_ADJUSTMENT = re.compile(r"^(?:aoci|accumulated other comprehensive (?:income|loss)|unrealized gains? (?:and|/) losses)$")
INTANGIBLE = re.compile(r"^(?:goodwill|(?:other )?intangibles?(?: assets)?|core deposit intangible|customer relationship intangible)(?:\b|$)")
VALID_SPAN = re.compile(r"[1-9]\d{0,2}$")


def aligned_tables(parser, raw):
    """Preserve reserved column positions under vertically merged HTML cells."""
    class AlignedFilingTables(parser.FilingTables):
        def __init__(self, contents):
            self.reserved_columns = []
            super().__init__(contents)

        def handle_starttag(self, tag, attrs):
            if tag == "table":
                self.reserved_columns.append({})
            if not self.stack or tag not in ("tr", "td", "th"):
                return super().handle_starttag(tag, attrs)
            reserved = self.reserved_columns[-1]
            current = self.stack[-1]
            if tag == "tr":
                row = len(current["rows"])
                for col in [col for col, (_, last) in reserved.items() if last < row]:
                    del reserved[col]
                return super().handle_starttag(tag, attrs)
            if current["row"] is None:
                return super().handle_starttag(tag, attrs)
            span = dict(attrs)
            height, width = span.get("rowspan", "1"), span.get("colspan", "1")
            if not VALID_SPAN.fullmatch(height or "") or not VALID_SPAN.fullmatch(width or ""):
                current["rectangular"] = False
                return
            height, width = int(height), int(width)
            row_index = len(current["rows"]) - 1
            column = sum(size for size, _ in current["row"])
            while column in reserved and reserved[column][1] >= row_index:
                gap = reserved[column][0]
                current["row"].append([gap, []])
                column += gap
            if any(start < column + width and start + span_width > column
                   for start, (span_width, last) in reserved.items() if last >= row_index):
                current["rectangular"] = False
                return
            if height > 1:
                reserved[column] = (width, row_index + height - 1)
            return super().handle_starttag(tag, [(key, value) for key, value in attrs if key != "rowspan"])

        def handle_endtag(self, tag):
            if tag == "table" and self.stack:
                self.reserved_columns.pop()
            return super().handle_endtag(tag)

    return AlignedFilingTables(raw).tables


def normalized(tangible, row):
    if not row:
        return ""
    name = tangible.label(row[0][2]).removesuffix(":").removeprefix("non-gaap ").removeprefix("subtract: ")
    return GAAP.sub("", re.sub(r"^\([a-z]\) ", "", name)).replace("paid-in-capital", "paid-in capital")


def is_parent(name):
    return PARENT.fullmatch(name) and "average" not in name.split() and not is_common(name) and not MINORITY.match(name)


def is_common(name):
    return "average" not in name.split() and (COMMON.fullmatch(name) or NAMED_COMMON.fullmatch(name))


def short_date_label(text, expected_year):
    match = re.fullmatch(r"(\d{1,2})[/-](\d{1,2})[/-](\d{2})", text)
    if not match:
        return text
    month, day, suffix = map(int, match.groups())
    century = expected_year // 100
    try:
        period = date(century * 100 + suffix, month, day)
    except ValueError:
        return text
    return f"{period:%B} {period.day}, {period.year}"


def category(name):
    if PREFERRED_ISSUANCE.match(name):
        return "preferred-issuance-cost"
    if PREFERRED.match(name):
        return "preferred"
    for kind, pattern in (("treasury", TREASURY), ("share-capital", COMMON_STOCK), ("contributed-capital", CAPITAL),
                          ("retained-earnings", RETAINED), ("comprehensive-income", COMPREHENSIVE),
                          ("employee-plan", EMPLOYEE), ("minority-interest", MINORITY)):
        if pattern.match(name):
            return kind
    return None


def printed_amount(tables, tangible, row, position, count):
    values = list(tangible.figures(tables, row))
    return values[position] if len(values) == count else None


def exact_or_absent(facts, tag, value):
    return not facts.get(tag) or facts[tag] == [value]


def table_columns(tables, tangible, adjust_dates, rows, end, period, annual=False):
    """Yield the fiscal-date columns of the anchor row."""
    amounts = list(tangible.figures(tables, rows[end]))
    headers = [[(left, right, short_date_label(label, int(period[:4]))) for left, right, label in row]
               for row in adjust_dates(rows[:end])]
    for position, (column, number, printed) in enumerate(amounts):
        if tangible.dated_column(tables, headers, column, period):
            yield position, len(amounts), number, printed
            continue
        if not annual or not period.endswith("-12-31"):
            continue
        # An annual audit table sometimes presents December 31 only in its title.
        for row in headers[:6]:
            years = [(left, right, value) for left, right, value in row if re.fullmatch(r"(?:19|20)\d{2}", value)]
            if (len(years) == len(amounts) and len({value for _, _, value in years}) == len(years)
                    and years[position][0] <= column < years[position][1] and years[position][2] == period[:4]):
                yield position, len(amounts), number, printed
                break


def consolidated_balance(tables, tangible, adjust_dates, rows, period, facts, annual):
    names = [normalized(tangible, row) for row in rows]
    totals = [i for i, name in enumerate(names) if ASSETS.fullmatch(name)]
    closings = [i for i, name in enumerate(names) if WHOLE.fullmatch(name)]
    if not totals and not closings:
        anonymous = [i for i, name in enumerate(names) if name == "total"]
        if len(anonymous) == 2 and "assets" in names[:anonymous[0]] and any(
                name in ("liabilities", "liabilities and stockholders' equity", "liabilities and shareholders' equity")
                for name in names[anonymous[0] + 1:anonymous[1]]):
            totals, closings = anonymous[:1], anonymous[1:]
    if len(totals) != 1 or len(closings) != 1 or totals[0] >= closings[0] or len(facts.get("Assets", [])) != 1:
        return
    asset_line, closing_line = totals[0], closings[0]
    liability_rows = [i for i in range(asset_line + 1, closing_line) if LIABILITIES.fullmatch(names[i])]
    if len(liability_rows) != 1:
        return
    liability_line = liability_rows[0]
    equity_rows = range(liability_line + 1, closing_line)
    if any(CONDITIONAL.search(name) and not TEMPORARY_MINORITY.fullmatch(name)
           for name in names[liability_line + 1:closing_line]):
        return
    for pos, count, asset_amount, asset_printed in table_columns(
            tables, tangible, adjust_dates, rows, asset_line, period, annual=annual):
        amounts = {i: item for i in range(liability_line, closing_line + 1)
                   if (item := printed_amount(tables, tangible, rows[i], pos, count)) is not None}
        if liability_line not in amounts or closing_line not in amounts or amounts[closing_line][1] != asset_amount:
            continue
        reported_parent = [i for i in equity_rows if i in amounts and is_parent(names[i])]
        reported_total = [i for i in equity_rows if i in amounts and names[i] == COMBINED]
        reported_common = [i for i in equity_rows if i in amounts and is_common(names[i])]
        if len(reported_parent) > 2 or len(reported_total) > 1 or len(reported_common) > 1:
            continue
        ignored = {*reported_parent, *reported_total, *reported_common}
        components, current_section = [], None
        for i in equity_rows:
            name, entry = names[i], amounts.get(i)
            if i in ignored:
                current_section = None
                continue
            kind = category(name)
            if TEMPORARY_MINORITY.fullmatch(name):
                kind = "temporary-minority-interest"
                current_section = None
            elif kind:
                current_section = kind
            elif current_section in ("preferred", "share-capital") and ISSUED.match(name):
                kind = current_section
            elif entry is not None and (entry[1] or not NON_EQUITY_HEADING.match(name)):
                break
            if entry is None:
                if NON_EQUITY_HEADING.match(name) or (name and not kind and not name.startswith("authorized")):
                    current_section = None
                continue
            if kind:
                components.append({"row": i + 1, "label": rows[i][0][2], "printed": entry[2],
                                   "category": kind, "amount": entry[1],
                                   "continuedStockClass": kind == "preferred" and PREFERRED.match(name) is None})
        else:
            categories = Counter(row["category"] for row in components)
            if not categories["share-capital"] or categories["retained-earnings"] != 1:
                continue
            outstanding = sum(row["amount"] for row in components
                              if row["category"] not in ("minority-interest", "temporary-minority-interest"))
            minority = sum(row["amount"] for row in components if row["category"] == "minority-interest")
            temporary_minority = sum(row["amount"] for row in components if row["category"] == "temporary-minority-interest")
            preferred_rows = [row for row in components if row["category"] in ("preferred", "preferred-issuance-cost")]
            preferred = sum(row["amount"] for row in preferred_rows)
            if preferred < 0 or outstanding - preferred <= 0:
                continue
            total = outstanding + minority
            liabilities = amounts[liability_line][1]
            if total + temporary_minority + liabilities != asset_amount or categories["temporary-minority-interest"] > 1:
                continue
            reported_equities = [amounts[i][1] for i in reported_parent]
            if reported_equities and reported_equities not in ([outstanding], [total], [outstanding, total]):
                continue
            if reported_total and amounts[reported_total[0]][1] != total:
                continue
            if not reported_parent and not reported_total:
                continue
            if reported_common and amounts[reported_common[0]][1] != outstanding - preferred:
                continue
            for scale in sorted(tangible.scales(tables, rows, asset_line)):
                if asset_amount * scale != facts["Assets"][0]:
                    continue
                if not exact_or_absent(facts, "Liabilities", liabilities * scale):
                    continue
                if not exact_or_absent(facts, "StockholdersEquity", outstanding * scale):
                    continue
                if not exact_or_absent(facts, "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest", total * scale):
                    continue
                if not exact_or_absent(facts, "MinorityInterest", minority * scale):
                    continue
                if not exact_or_absent(facts, "RedeemableNoncontrollingInterestEquityCarryingAmount", temporary_minority * scale):
                    continue
                yield {"fiscalAmountPosition": pos + 1, "amountScale": scale, "assetRow": asset_line + 1,
                       "printedAssets": asset_printed, "assets": int(asset_amount * scale),
                       "liabilities": int(liabilities * scale), "parentEquity": int(outstanding * scale),
                       "minorityInterest": int(minority * scale), "temporaryMinorityInterest": int(temporary_minority * scale),
                       "preferredCarryingValue": int(preferred * scale),
                       "commonEquity": int((outstanding - preferred) * scale),
                       "explicitCommonEquityRow": reported_common[0] + 1 if reported_common else None,
                       "components": [{**c, "amount": int(c["amount"] * scale)} for c in components]}


def issuer_corroboration(tables, tangible, adjust_dates, rows, period, candidate, annual):
    names = [normalized(tangible, row) for row in rows]
    common = candidate["commonEquity"]
    parent = candidate["parentEquity"]
    preferred = candidate["preferredCarryingValue"]
    for i, name in enumerate(names):
        if is_common(name):
            columns = list(table_columns(tables, tangible, adjust_dates, rows, i, period, annual))
            if not columns and any(normalized(tangible, row) == "at period end" for row in rows[:i]):
                quarter = {"03-31": "first", "06-30": "second", "09-30": "third", "12-31": "fourth"}.get(period[5:])
                values = list(tangible.figures(tables, rows[i]))
                for pos, (column, amount, printed) in enumerate(values):
                    headers = {text.lower() for row in rows[:5] for left, right, text in row if left <= column < right}
                    if quarter in headers and {text for text in headers if re.fullmatch(r"\d{4}", text)} == {period[:4]}:
                        columns.append((pos, len(values), amount, printed))
            for _, _, value, printed in columns:
                for scale in sorted(tangible.scales(tables, rows, i)):
                    if value * scale == common:
                        yield {"row": i + 1, "label": rows[i][0][2], "printed": printed,
                               "commonEquity": common, "basis": "same-date-original-stated-common-equity"}
        if not is_parent(name) and name != "total equity":
            continue
        for pos, count, value, printed in table_columns(tables, tangible, adjust_dates, rows, i, period, annual):
            for scale in sorted(tangible.scales(tables, rows, i)):
                if value * scale != parent:
                    continue
                changes = []
                preferred_deduction = 0
                resulting = parent
                for j in range(i + 1, min(i + 12, len(rows))):
                    deduction_label = names[j]
                    if not deduction_label or deduction_label in ("less", "adjustments"):
                        continue
                    amount = printed_amount(tables, tangible, rows[j], pos, count)
                    if amount is None:
                        break
                    if is_common(deduction_label) or TCE.fullmatch(deduction_label):
                        if (changes and preferred_deduction == preferred and resulting == amount[1] * scale
                                and resulting > 0 and (not is_common(deduction_label) or resulting == common)):
                            yield {"row": j + 1, "label": rows[j][0][2], "parentRow": i + 1,
                                   "printedParentEquity": printed, "preferredCarryingValue": preferred,
                                   "commonEquity": common, "basis": "same-date-issuer-deduction-bridge", "deductions": changes}
                        break
                    if "liquidation preference" in deduction_label or not (
                            PREFERRED.match(deduction_label) or PREFERRED_ISSUANCE.match(deduction_label)
                            or INTANGIBLE.match(deduction_label) or ACCUMULATED_ADJUSTMENT.match(deduction_label)):
                        break
                    adjustment = int(abs(amount[1]) * scale)
                    if PREFERRED_ISSUANCE.match(deduction_label):
                        adjustment = -adjustment
                    if ACCUMULATED_ADJUSTMENT.match(deduction_label):
                        adjustment = int(-amount[1] * scale)
                    if PREFERRED.match(deduction_label):
                        preferred_deduction += adjustment
                    resulting -= adjustment
                    changes.append({"row": j + 1, "label": rows[j][0][2], "amount": adjustment, "printed": amount[2]})


def reconcile(tables, tangible, adjust_dates, raw, period, facts, annual=False):
    document = aligned_tables(tables, raw)
    candidates, issues = [], set()
    for number, rows in enumerate(document, 1):
        for balance in consolidated_balance(tables, tangible, adjust_dates, rows, period, facts, annual):
            preferred = balance["preferredCarryingValue"]
            proof = []
            if preferred:
                matching = [tag for tag in ("PreferredStockIncludingAdditionalPaidInCapital", "PreferredStockCarryingValue")
                            if facts.get(tag) == [preferred]]
                if (any(facts.get(tag) and facts[tag] != [preferred]
                        for tag in ("PreferredStockIncludingAdditionalPaidInCapital", "PreferredStockCarryingValue"))
                        or any(facts.get("RedeemablePreferredStockCarryingAmount", []))):
                    issues.add("preferred-carrying-value-conflicts-with-original-tags")
                    continue
                if matching:
                    proof.append({"basis": "filed-preferred-carrying-value-tag", "tags": matching})
                tagging = [tag for tag in ("PreferredStockValue", "PreferredStockValueOutstanding")
                           if facts.get(tag) == [preferred]]
                capital = [row["amount"] for row in balance["components"] if row["category"] == "contributed-capital"]
                if tagging and len(capital) == 1 and facts.get("AdditionalPaidInCapitalCommonStock") == capital:
                    proof.append({"basis": "exact-preferred-value-and-independently-tagged-common-paid-in-capital",
                                  "preferredValueTags": tagging, "commonPaidInCapital": capital[0]})
                if balance["explicitCommonEquityRow"]:
                    proof.append({"basis": "stated-common-equity-on-consolidated-balance-sheet",
                                  "row": balance["explicitCommonEquityRow"]})
                else:
                    proof.extend({"table": i, **entry} for i, other in enumerate(document, 1)
                                 for entry in issuer_corroboration(tables, tangible, adjust_dates, other, period, balance, annual))
                if not proof:
                    issues.add("preferred-attribution-needs-independent-carrying-value-or-common-equity")
                    continue
            else:
                if any(value for tag in PREFERRED_FACTS for value in facts.get(tag, [])) or any(
                        not NO_PREFERRED_ISSUED.search(row["label"].lower()) for row in balance["components"]
                        if row["category"] in ("preferred", "preferred-issuance-cost")):
                    issues.add("zero-preferred-carrying-value-with-unresolved-preferred-claims")
                    continue
                proof.append({"basis": "all-common-parent-equity-from-closed-statement"})
            candidates.append({"table": number, **balance, "attribution": proof})
    values = {row["commonEquity"] for row in candidates}
    if len(values) == 1:
        return {"status": "reconciled", "commonEquity": candidates[0]["commonEquity"], "proof": candidates[0]}
    if values:
        issues.add("conflicting-common-equity-measurements")
    return {"status": "unresolved", "reasons": sorted(issues) or ["no-matching-dated-consolidated-equity-bridge"]}
