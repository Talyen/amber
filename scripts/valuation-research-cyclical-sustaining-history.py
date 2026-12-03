"""Index sustaining-investment disclosure leads across all archived cyclical annuals."""

import argparse
from collections import Counter
from concurrent.futures import ProcessPoolExecutor
import json
from pathlib import Path
import re
import runpy


HERE = Path(__file__).resolve()
STATEMENTS = runpy.run_path(str(HERE.with_name("valuation-research-cyclical-statements.py")))
NOTES = STATEMENTS["NOTES"]
STATEMENT_RECEIPT = "cyclical-statement-review-receipt"
SUSTAINING_NOUN = (
    r"(?:sustaining(?: maintenance)?|maintenance(?: and reliability)?|stay[- ]in[- ]business|"
    r"base[ /-]+maintenance|replacement) (?:and growth )?"
    r"(?:capex|capital(?: (?:expenditures?|investments?|spending|projects?))?)"
)
SUSTAINING = re.compile(
    rf"\b{SUSTAINING_NOUN}\b|\bcapital (?:required |needed )?to (?:sustain|maintain) (?:production|operations|assets)\b",
    re.I,
)
GROWTH = re.compile(r"\b(?:development|expansion|growth|strategic) (?:capital|capex|projects?)\b", re.I)
OUTLOOK = re.compile(
    r"\b(?:anticipat\w+|budget(?:s|ed)?|estimat(?:e|ed|es)|expect\w+|forecast\w*|guidance|"
    r"intend\w*|plans? to|plans? includes?|planned|projected|proposed|target\w*|will (?:be|include|invest|spend))\b",
    re.I,
)
PAST = re.compile(
    r"\b(?:actual|incurred|paid|spent|invested|totaled|amounted to|were spent|consisted of|"
    r"capital (?:expenditures|investments) were|spent less|cash flows? used)\b",
    re.I,
)
RETROSPECTIVE_FRAME = re.compile(
    r"\b(?:during|for|in) (?:the )?(?:fiscal )?(?:years? ended )?((?:19|20)\d{2})\b", re.I,
)
MONEY = re.compile(r"(?:\$|\bUSD\s*|\bC\$)\s*\(?\d[\d,]*(?:\.\d+)?(?: (?:million|billion|thousand))?|"
                   r"\b\d[\d,]*(?:\.\d+)? (?:million|billion|thousand)\b", re.I)
PERCENT_OF_CAPITAL = re.compile(r"percent of ((?:19|20)\d{2})(?: (projected|capital budget|capital spending))?$", re.I)
PERCENT_VALUE = re.compile(r"(\d+(?:\.\d+)?)\s*%$")
TURNAROUND = NOTES["DISCLOSURES"]["refining-turnarounds"]
ROW_SUSTAINING = re.compile(
    rf"(?:total )?(?:{SUSTAINING_NOUN}|maintenance|sustaining|regulatory and sustaining|sustaining projects?)"
    r"(?:, including .{1,80}| \([^)]{1,80}\))?$",
    re.I,
)
ROW_GROWTH = re.compile(
    r"(?:total )?(?:growth|expansion|discretionary|strategic(?:/economic)?|regulatory|income improvement)"
    r"(?: (?:capex|capital(?: (?:expenditures?|investments?|spending))?|projects?))?(?: \([^)]{1,80}\))?$",
    re.I,
)
TABLE_CAPITAL = re.compile(r"\b(?:capital expenditures|capital spending|capital investments|capex)\b", re.I)
SHORT_PAST = re.compile(r"\bactuals?\b", re.I)
YEAR_AND_STATUS = re.compile(
    r"(?:(?P<first>(?:19|20)\d{2})\s+(?P<lastStatus>actuals?|budget(?:ed)?|estimate(?:d)?|plan)|"
    r"(?P<firstStatus>actuals?|budget(?:ed)?|estimate(?:d)?|plan)\s+(?P<last>(?:19|20)\d{2}))(?: \(\d+\))?$",
    re.I,
)
SENTENCE_BREAK = re.compile(r"(?<=[.!?])\s+(?=[A-Z0-9(])")
HINTS = (
    "actualCapitalWording", "classifiedCapitalTable", "undatedAmountWording", "unresolvedCapitalTable",
    "outlookCapitalWording", "outlookCapitalTable", "turnaroundWording", "capitalContext",
)
REVIEW_HINTS = ("actualCapitalWording", "classifiedCapitalTable")


def text_leads(blocks, fiscal_year):
    results = {name: [] for name in HINTS}
    for index, block in enumerate(blocks, 1):
        if not SUSTAINING.search(block) and not TURNAROUND.search(block):
            continue
        for sentence_index, sentence in enumerate(SENTENCE_BREAK.split(block), 1):
            match = SUSTAINING.search(sentence)
            if match:
                money = MONEY.search(sentence)
                referred_years = RETROSPECTIVE_FRAME.findall(sentence)
                past = PAST.search(sentence) or any(year <= fiscal_year for year in referred_years)
                outlook = OUTLOOK.search(sentence) or any(year > fiscal_year for year in referred_years)
                if money and outlook:
                    kind = "outlookCapitalWording"
                elif money and past:
                    kind = "actualCapitalWording"
                elif money:
                    kind = "undatedAmountWording"
                else:
                    kind = "capitalContext"
                results[kind].append({
                    "block": index, "sentence": sentence_index,
                    "label": match[0], "mentionsGrowthCapital": bool(GROWTH.search(sentence)),
                    "containsRetrospectiveWording": bool(past), "firstMoneyMarker": money[0] if money else None,
                    "printedYears": re.findall(r"\b(?:19|20)\d{2}\b", sentence),
                })
            elif (match := TURNAROUND.search(sentence)) and NOTES["MONEY_MARKER"].search(sentence):
                results["turnaroundWording"].append({"block": index, "sentence": sentence_index, "label": match[0]})
    return results


def row_spending_kind(label, table_has_capital, has_growth):
    if not ROW_SUSTAINING.fullmatch(label):
        return False
    return table_has_capital or has_growth or bool(SUSTAINING.fullmatch(label))


def qualified_date_headers(table, stop):
    for index, row in enumerate(table[:stop]):
        for left, right, text in row:
            match = YEAR_AND_STATUS.fullmatch(text)
            if match:
                yield index, left, right, match["first"] or match["last"], text


def displayed_scale(table, stop):
    marked = {STATEMENTS["MULTIPLIER"][word] for row in table[:stop] for _, _, text in row
              if (match := STATEMENTS["SCALE"].search(text))
              for word in STATEMENTS["MULTIPLIER"] if word in match[0].lower()}
    return next(iter(marked), None) if len(marked) == 1 else None


def table_reading(row, ordinal, index, bounds, period, scale, headers):
    candidate = STATEMENTS["original_value"](row, *bounds, aligned=True)
    if candidate is None or candidate[0] <= 0:
        return None
    _, col, printed = candidate
    return {"table": ordinal, "row": index + 1, "column": col + 1, "label": row[0][2],
            "printedAmount": printed, "periodEnd": period, "printedScale": scale, "periodMarkers": headers}


def percent_of_capital_readings(table, ordinal, index, row, period):
    for at, line in enumerate(table[:index]):
        for left, right, title in line:
            match = PERCENT_OF_CAPITAL.fullmatch(title)
            if not match or period[5:] != "12-31":
                continue
            headings = [text for header in table[at + 1:index] for start, end, text in header
                        if left <= start < right and TABLE_CAPITAL.search(text)]
            if not (match[2] or headings):
                continue
            projected = (match[2] or "").lower() in ("projected", "capital budget") or any(OUTLOOK.search(header) for header in headings)
            if match[1] != period[:4] and not projected:
                continue
            kind = "outlookCapitalTable" if projected else "classifiedCapitalTable"
            values = [(start, text) for start, _, text in row[1:] if left <= start < right or start == right and text == "%"]
            printed = "".join(text for _, text in values)
            if values and PERCENT_VALUE.fullmatch(printed):
                yield kind, {"table": ordinal, "row": index + 1, "column": values[0][0] + 1, "label": row[0][2],
                             "printedAmount": printed, "periodEnd": f"{match[1]}-12-31", "printedUnit": "percent-of-capital",
                             "periodMarkers": [title, *headings]}


def selected_columns(table, ordinal, index, row, period):
    amounts = {}
    for left, right, scale in STATEMENTS["dated_columns"](table, index, period):
        headers = [text for line in table[:index] for start, end, text in line
                   if start <= left < end and (SHORT_PAST.search(text) or OUTLOOK.search(text))]
        if reading := table_reading(row, ordinal, index, (left, right), period, scale, headers):
            amounts[reading["column"]] = reading
    for _, left, right, year, label in qualified_date_headers(table, index):
        if year == period[:4] and (reading := table_reading(
                row, ordinal, index, (left, right), period, displayed_scale(table, index), [label])):
            amounts[reading["column"]] = reading
    return list(amounts.values())


def classified_columns(table, ordinal, period):
    results = []
    for at, left, right, year, label in qualified_date_headers(table, 8):
        if year != period[:4]:
            continue
        for headings_at, header in enumerate(table[at + 1:10], at + 1):
            pool = [cell for cell in header if left <= cell[0] and cell[1] <= right]
            spending = [cell for cell in pool if ROW_SUSTAINING.fullmatch(cell[2])]
            complementary = [cell[2] for cell in pool if ROW_GROWTH.fullmatch(cell[2])]
            scale = displayed_scale(table, headings_at + 1)
            if not spending or not complementary or not scale or not any(cell[2].lower() == "total" for cell in pool):
                continue
            for index, row in enumerate(table[headings_at + 1:], headings_at + 1):
                if not row or not any(ch.isalpha() for ch in row[0][2]):
                    continue
                for start, end, category in spending:
                    reading = table_reading(row, ordinal, index, (start, end), period, scale, [label])
                    if reading:
                        results.append({**reading, "capitalColumn": category, "complementaryLabels": complementary})
    return results


def table_leads(tables, period, results):
    for ordinal, table in enumerate(tables, 1):
        labels = [(index, row, STATEMENTS["row_label"](row)) for index, row in enumerate(table) if row]
        for cell in classified_columns(table, ordinal, period):
            kind = "outlookCapitalTable" if any(OUTLOOK.search(header) for header in cell["periodMarkers"]) else "classifiedCapitalTable"
            results[kind].append(cell)
        if not any(ROW_SUSTAINING.fullmatch(label) for _, _, label in labels):
            continue
        table_has_capital = any(TABLE_CAPITAL.search(text) for row in table for _, _, text in row)
        complementary_labels = [label for _, _, label in labels if ROW_GROWTH.fullmatch(label)]
        for index, row, label in labels:
            if not row_spending_kind(label, table_has_capital, complementary_labels):
                continue
            percentage = list(percent_of_capital_readings(table, ordinal, index, row, period))
            if percentage:
                for kind, reading in percentage:
                    results[kind].append({**reading, "complementaryLabels": complementary_labels})
                continue
            cells = selected_columns(table, ordinal, index, row, period)
            if cells:
                for cell in cells:
                    if any(OUTLOOK.search(header) for header in cell["periodMarkers"]):
                        kind = "outlookCapitalTable"
                    elif cell["periodMarkers"] or table_has_capital or complementary_labels:
                        kind = "classifiedCapitalTable"
                    else:
                        kind = "unresolvedCapitalTable"
                    results[kind].append({**cell, "complementaryLabels": complementary_labels})
                continue
            has_number = any(STATEMENTS["TABLES"]["number"](row[1:], i) for i in range(len(row) - 1))
            if not has_number:
                continue
            labeled_cells = [text for prev in table[:index] for _, _, text in prev if SHORT_PAST.search(text) or OUTLOOK.search(text)]
            results["unresolvedCapitalTable"].append({
                "table": ordinal, "row": index + 1, "label": row[0][2], "unmatchedNumericRow": has_number,
                "complementaryLabels": complementary_labels, "periodMarkers": labeled_cells,
            })


def find_leads(item):
    accession, target, pin = item
    record = {"cik": target["cik"], "periodEnd": target["periodEnd"], "acceptedAt": target["acceptedAt"], "source": target["source"]}
    if not pin.get("html"):
        return accession, {**record, "status": pin["status"], "hits": {}}
    raw = STATEMENTS["read_archive"](pin["html"], decode=False)
    if STATEMENTS["DIGEST"](raw) != pin["htmlSha256"]:
        raise ValueError(f"Original annual report differs from the pinned statement source: {accession}")
    blocks = NOTES["BLOCKS"](raw)
    if not blocks or not re.search(r"10\s*[-–—]?\s*K\b", " ".join(blocks[:90]), re.I):
        raise ValueError(f"Source does not identify an original annual report on Form 10-K: {accession}")
    results = text_leads(blocks, target["periodEnd"][:4])
    if any(SUSTAINING.search(block) or ROW_SUSTAINING.fullmatch(block) for block in blocks):
        tables = STATEMENTS["ALIGNED"]["aligned_tables"](type("Parser", (), STATEMENTS["TABLES"]), raw)
        table_leads(tables, target["periodEnd"], results)
    return accession, {
        **record, "status": "screened", "htmlSha256": pin["htmlSha256"],
        "hits": {name: leads for name, leads in results.items() if leads},
    }


def counts_by_formation(histories, results):
    coverage = []
    for formation in histories:
        counts = Counter()
        number_of_years = Counter()
        rows = []
        for history in formation["histories"]:
            if not history["consecutive"]:
                continue
            annuals = [row["filing"]["accession"] for row in history["annuals"]]
            if len(annuals) != 5 or len(set(annuals)) != 5:
                raise ValueError("Each screened formation history must use its five distinct frozen originals")
            yearly = {access: [name for name in HINTS if name in results[access]["hits"]] for access in annuals}
            reviewed = sum(results[access]["status"] == "screened" for access in annuals)
            review_years = sum(any(name in REVIEW_HINTS for name in hints) for hints in yearly.values())
            counts["consecutiveIssuerHistories"] += 1
            counts["allFiveOriginalsScreened"] += reviewed == 5
            number_of_years[review_years] += 1
            rows.append({"issuer": history["issuer"], "screenedYears": reviewed, "yearsWithReviewLead": review_years,
                         "annualLeads": yearly})
        coverage.append({"decisionAt": formation["decisionAt"], **counts,
                         "issuerHistoriesByYearsWithReviewLead": [number_of_years[years] for years in range(6)], "histories": rows})
    return coverage


def replay(workers):
    histories, _, targets, _, frozen = STATEMENTS["inputs"]()
    receipt, receipt_sha = STATEMENTS["load_receipt"](STATEMENT_RECEIPT)
    if receipt["dependencySha256"] != frozen:
        raise ValueError("Sustaining history screening requires the frozen statement archive")
    pins = STATEMENTS["read_archive"](receipt["documents"])
    if pins.keys() != targets.keys():
        raise ValueError("Each registered original filing must have a disposition in the statement archive")
    with ProcessPoolExecutor(max_workers=workers) as pool:
        results = dict(pool.map(find_leads, ((accession, targets[accession], pins[accession]) for accession in sorted(targets)),
                                chunksize=4))
    coverage = counts_by_formation(histories, results)
    return {
        "schemaVersion": 1, "mode": "cyclical-original-annual-sustaining-history-lead-screen",
        "dependencySha256": {STATEMENT_RECEIPT: receipt_sha, **frozen},
        "sourceCodeSha256": {path.name: STATEMENTS["DIGEST"](path.read_bytes()) for path in (
            HERE, HERE.with_name("valuation-research-cyclical-statements.py"), HERE.with_name("valuation-research-cyclical-notes.py"),
            HERE.with_name("read-valuation-bank-eps-notes.py"), HERE.with_name("read-valuation-bank-common-equity.py"),
            HERE.with_name("read-valuation-bank-earnings-tables.py"),
        )},
        "policy": "Search the five registered original annuals per formation history. Review priority uses a dated capital table "
                  "or a same-sentence money marker and retrospective wording. A lead still requires validation of the described "
                  "period, actual versus budget, segment, measurement basis, ownership and category. Lead counts describe this "
                  "screen's reach and do not set an upper bound on what other filings or exhibits can establish.",
        "reviewPriorityHints": REVIEW_HINTS, "originalFilings": len(results),
        "statusCounts": dict(sorted(Counter(row["status"] for row in results.values()).items())),
        "filingsWithHint": {name: sum(name in row["hits"] for row in results.values()) for name in HINTS},
        "formations": [{key: value for key, value in formation.items() if key != "histories"} for formation in coverage],
        "detail": STATEMENTS["archive_json"]({"filings": results, "formations": coverage}),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workers", type=int, choices=(1, 2, 3, 4), default=3)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    result = replay(args.workers)
    with args.output.open("x") as output:
        json.dump(result, output, indent=2)
        output.write("\n")
