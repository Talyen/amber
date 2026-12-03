"""Read dated parent equity movements with their original HTML column positions."""

from datetime import date, datetime
from decimal import Decimal
import re
from typing import NamedTuple, Optional


BALANCE_DATE = re.compile(r"(?:balances?(?:,| at| as of| on)? )?"
                          r"((?:January|March|June|September|December) \d{1,2},? \d{4})"
                          r"(?:, as previously reported)?", re.I)
BEGINNING = re.compile(r"beginning balance|(?:balance|total .+ equity) at beginning of period", re.I)
ENDING = re.compile(r"ending balance|(?:balance|total .+ equity) at end of period", re.I)
SUPPLEMENTAL_BALANCE = re.compile(r"Balance at \w+ \d{1,2}, \d{4}", re.I)
INCOME_LABEL = re.compile(r"net (?:earnings|income|loss)(?: \((?:income|loss)\))?"
                          r"(?: for (?:the )?(?:period|quarter)| attributable to .+)?", re.I)
COMPREHENSIVE = re.compile(r"(?:total )?comprehensive (?:\((?:income|loss)\) )?(?:income|loss)"
                           r"(?: \((?:income|loss)\))?(?:, net of (?:income )?tax(?:es)?)?", re.I)


class StatementRow(NamedTuple):
    location: tuple[int, int]
    label: str
    source: str
    day: Optional[str]
    amount: Optional[Decimal]
    retained: list[Decimal]
    oci: list[Decimal]
    minority: Optional[Decimal]
    ambiguous: bool


def key(label):
    return re.sub(r"[^a-z]", "", label.casefold())


def clean(label):
    return re.sub(r"(?:\s*\((?:unaudited|audited|\d{1,2}|[a-z])\))+$", "", label, flags=re.I).strip().rstrip(":")


def balance_day(label):
    found = BALANCE_DATE.fullmatch(clean(label).replace("JANAURY", "JANUARY"))
    if not found:
        return None
    return datetime.strptime(found[1].replace(",", "").title(), "%B %d %Y").date().isoformat()


def parent_spans(table):
    headings = {}
    for row in table[:8]:
        if row and (balance_day(row[0][2]) or BEGINNING.fullmatch(clean(row[0][2]))):
            break
        for left, right, text in row:
            if left:
                headings.setdefault((left, right), []).append(text)
    return {span: " ".join(cells) for span, cells in headings.items()}


def amounts(parser, row, span):
    return [parsed[0] for index, (left, _, text) in enumerate(row[1:])
            if span[0] <= left < span[1] and text != ")" and (parsed := parser.number(row[1:], index))]


def statement_roles(table):
    headers = parent_spans(table)
    retained = [span for span, title in headers.items()
                if key(title) in ("retainedearnings", "undividedprofits", "accumulateddeficit")]
    oci = [span for span, title in headers.items() if key(title).startswith(("aoci", "accumulatedother"))]
    if not retained or not oci:
        return []
    minority = [span for span, title in headers.items() if key(title).startswith(("noncontrolling", "minorityinterest"))]
    totals = [(span, title) for span, title in headers.items()
              if key(title) in ("totalequity", "total", "totalstockholdersequity", "totalshareholdersequity",
                                "totalcommonshareholdersequity", "totalcommonstockholdersequity",
                                "shareholdersequity", "stockholdersequity")]
    roles = []
    for total, title in totals:
        if len(minority) > 1:
            continue
        if minority and total[0] > minority[0][0] and key(title) in ("total", "totalequity"):
            roles.append((total, minority[0], title, retained[0], oci[0]))
        elif not minority or total[1] <= minority[0][0]:
            roles.append((total, None, title, retained[0], oci[0]))
    return roles


def ytd_heading(label, period):
    if period.endswith("12-31"):
        return False
    instant = date.fromisoformat(period)
    length = {3: "three", 6: "six", 9: "nine"}[instant.month]
    return bool(re.fullmatch(rf"{length} months ended {instant:%B} {instant.day},? {instant.year}", clean(label), re.I))


def parent_rows(parser, indexed, total, minority, retained, oci, period):
    output = []
    ytd = False
    for location, row in indexed:
        if not row or row[0][0] >= total[0]:
            continue
        source_label = row[0][2]
        label = clean(source_label)
        shown = balance_day(label)
        if re.search(r"\bmonths ended\b", label, re.I):
            ytd = ytd_heading(label, period)
        if BEGINNING.fullmatch(label):
            shown = f"{period[:4]}-01-01" if ytd else None
        elif ENDING.fullmatch(label):
            shown = period if ytd else None
            ytd = False
        values = amounts(parser, row, total)
        minority_values = amounts(parser, row, minority) if minority else []
        ambiguous = len(values) > 1 or len(minority_values) > 1
        minority_value = minority_values[0] if len(minority_values) == 1 else None
        amount = values[0] - (minority_value or 0) if len(values) == 1 and not ambiguous else None
        output.append(StatementRow(location, label, source_label, shown, amount, amounts(parser, row, retained),
                                   amounts(parser, row, oci), minority_value, ambiguous))
    return output


def movement_rows(rows):
    result, labels, split, subtotal_basis = [], [], [], []
    income = None
    accumulated_oci = minority_comprehensive = 0
    for location, label, source, shown, amount, retained, oci, minority, _ in rows:
        if shown:
            shown_date = date.fromisoformat(shown)
            label = f"Balance at {shown_date:%B} {shown_date.day}, {shown_date.year}"
            income = None
        elif INCOME_LABEL.fullmatch(label):
            label = "Net income"
            income, accumulated_oci, minority_comprehensive = amount, 0, minority or 0
        elif COMPREHENSIVE.fullmatch(label):
            if (income is None and amount is not None and len(retained) == len(oci) == 1
                    and retained[0] + oci[0] == amount and all(value == int(value) for value in (retained[0], oci[0]))
                    and not label.casefold().startswith("total ")):
                result.extend([("Net income", [int(retained[0])]), ("Other comprehensive income", [int(oci[0])])])
                split.append({"table": location[0], "row": location[1], "label": source,
                              "incomeShown": int(retained[0]), "ociShown": int(oci[0])})
                income, accumulated_oci, minority_comprehensive = retained[0], oci[0], 0
                continue
            if (income is not None and minority is None and minority_comprehensive
                    and amount == income + accumulated_oci + minority_comprehensive):
                subtotal_basis.append({"table": location[0], "row": location[1],
                                       "amountShown": int(amount), "lessNoncontrolling": int(minority_comprehensive)})
                amount -= minority_comprehensive
            label = "Comprehensive income"
        elif label.casefold() == "adjusted" and income is None:
            label = "Adjusted beginning balance"
        elif amount is not None:
            if (len(oci) == 1 and amount == oci[0] and re.match(
                    r"(?:change in unrealized|minimum liability pension adjustment)", label, re.I)):
                label = "Other comprehensive income"
            elif re.search(r"(?:^stock repurchases|^repurchases of |shares repurchased and retired)", label, re.I):
                label = "Repurchase of common stock"
            elif re.search(r"(?:^acquisition, net of issuance costs|issuance of .*\bacquisition\b|warrant acquired .*acquisition)", label, re.I):
                label = "Stock issued for acquisition"
            elif re.match(r"transition adjustment - CECL|adjustment to apply recent accounting", label, re.I):
                label = "Cumulative effect of accounting change"
        if amount is not None and label.casefold().startswith("other comprehensive "):
            accumulated_oci += amount
            minority_comprehensive += minority or 0
        if label != source:
            labels.append({"table": location[0], "row": location[1], "label": source, "interpretedAs": label})
        result.append((label, [int(amount)] if amount is not None and amount == int(amount) else []))
    return result, labels, split, subtotal_basis


def table_statement(tables, parser, equity, period, parent_open, parent_close, tagged_income, *,
                    requires_zero_minority=(False, False), debug=False):
    start, prior = f"{period[:4]}-01-01", f"{int(period[:4]) - 1}-12-31"
    solutions, failures = {}, []
    for number, table in enumerate(tables, 1):
        for total, minority, heading, retained, oci in statement_roles(table):
            indexed = [((number, row_number), row) for row_number, row in enumerate(table, 1)]
            if number < len(tables) and table and table[-1] and balance_day(table[-1][0][2]) in (prior, start):
                indexed.extend(((number + 1, row_number), row) for row_number, row in enumerate(tables[number], 1))
            rows = parent_rows(parser, indexed, total, minority, retained, oci, period)
            for at, opening in enumerate(rows):
                if opening.day not in (prior, start) or opening.amount is None:
                    continue
                if requires_zero_minority[0] and opening.minority != 0:
                    continue
                scales = [scale for scale in (1, 1_000, 1_000_000) if opening.amount * scale == parent_open]
                if not scales:
                    continue
                for finish in range(at + 1, len(rows)):
                    closing = rows[finish]
                    if closing.day not in (None, period) and (closing.day < start or closing.day > period):
                        break
                    if closing.day != period or closing.amount is None or closing.amount * scales[0] != parent_close:
                        continue
                    if requires_zero_minority[1] and closing.minority != 0:
                        continue
                    if any(line.ambiguous or (line.amount is not None and line.amount != int(line.amount))
                           for line in rows[at:finish + 1]):
                        continue
                    segment, labels, split, subtotals = movement_rows(rows[at:finish + 1])
                    result = equity.reconcile_rows(segment, parent_open, parent_close, tagged_income, scales[0], 1,
                                                   period_balance=SUPPLEMENTAL_BALANCE)
                    if result["status"] != "reconciled":
                        if debug:
                            failures.append((number, result))
                        continue
                    signature = tuple((item["category"], item["amountUsd"]) for item in result["movements"])
                    result["sourceColumn"] = {"table": number, "heading": heading, "start": total[0], "end": total[1],
                                              "opening": list(opening.location), "closing": list(closing.location)}
                    if minority:
                        result["sourceColumn"]["deductedNoncontrollingSpan"] = list(minority)
                    if labels:
                        result["originalRowLabels"] = labels
                    if split:
                        result["filedComprehensiveIncomeComponents"] = split
                    if subtotals:
                        result["consolidatedComprehensiveSubtotals"] = subtotals
                    solutions.setdefault(signature, result)
    observed = next(iter(solutions.values())) if len(solutions) == 1 else None
    return (observed, failures) if debug else observed
