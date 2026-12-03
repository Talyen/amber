"""Recover annual operating income and investment from original cyclical issuer statements."""

import argparse
from collections import Counter
from concurrent.futures import ProcessPoolExecutor
from datetime import datetime
import gzip
import json
from pathlib import Path
import re
import runpy


ROOT = Path("research/valuation")
HERE = Path(__file__).resolve()
NOTES = runpy.run_path(str(HERE.with_name("valuation-research-cyclical-notes.py")))
TABLES = runpy.run_path(str(HERE.with_name("read-valuation-bank-earnings-tables.py")))
ALIGNED = runpy.run_path(str(HERE.with_name("read-valuation-bank-common-equity.py")))
STORE, ARCHIVE, DIGEST = (NOTES[key] for key in ("STORE", "archive", "checksum"))
FREEZE = "cyclical-filing-freeze"
NOTE_SCREEN = "cyclical-filing-notes-receipt"
YEAR = re.compile(r"(?:19|20)\d{2}")
ANNUAL = re.compile(r"\b(?:(?:fiscal )?years?|(?:52|53) weeks|twelve months) ended\b", re.I)
PERIOD_OTHER = re.compile(r"\b(?:three|six|nine|3|6|9) months ended\b", re.I)
NONSTATEMENT = re.compile(r"\b(?:non[- ]gaap|pro forma|adjusted ebitda|per barrel|quarters? ended)\b", re.I)
SCALE = re.compile(r"\b(?:in (?:thousands|millions|billions)|(?:thousands|millions|billions) of (?:u\.?s\.? )?dollars)\b", re.I)
MULTIPLIER = {"thousands": 1000, "millions": 1000000, "billions": 1000000000}
REVENUE = re.compile(
    r"(?:total (?:operating )?(?:revenues?|net sales|sales)|(?:operating )?revenues?|net sales|"
    r"sales(?: and other operating revenues?)?|sales and other operating income)$", re.I)
OPERATING = re.compile(
    r"(?:(?:total )?operating (?:\((?:income|loss)\) )?(?:income|loss|profit|earnings)(?: \((?:profit|income|loss)\))?|"
    r"(?:\((?:income|loss)\) )?(?:income|loss|earnings)(?: \((?:income|loss)\))? from operations)$", re.I)
PRETAX = re.compile(
    r"(?:\((?:income|loss)\) )?(?:income|loss|earnings)(?: \((?:income|loss)\))? (?:from continuing operations )?"
    r"before (?:(?:provision|benefit) for )?(?:income )?tax(?:es| expense| benefit)?(?: \((?:expense|benefit)\))?$", re.I)
NET = re.compile(r"(?:consolidated )?net (?:\((?:loss|income)\) )?(?:income|loss|earnings)(?: \((?:loss|income)\))?$", re.I)
CASH_SECTIONS = {
    name: re.compile(
        r"(?:net )?cash (?:flows? )?(?:provided by|used in|used by|from|\(used in\) provided by)"
        r"(?: \((?:provided by|used in)\))? " + name + r" activities(?: from continuing operations)?$", re.I)
    for name in ("operating", "investing", "financing")
}
CAPEX = re.compile(
    r"(?:capital expenditures|purchases of (?:property,? plant(?:,)? and equipment|property and equipment)|"
    r"additions to (?:property,? plant(?:,)? and equipment|property and equipment)|"
    r"(?:payments|expenditures) (?:to acquire|for) (?:property,? plant(?:,)? and equipment|property and equipment))$", re.I)
VIE_CAPEX_BLOCK = re.compile(r"Capital expenditures of VIEs", re.I)
NON_VIE_CAPEX = re.compile(r"Capital expenditures \(excluding (?:variable interest entities \(VIEs\)|VIEs)\)", re.I)
VIE_CAPEX_ROWS = (re.compile(r"Diamond Green Diesel Holdings LLC \(DGD\)|DGD", re.I), re.compile(r"Other VIEs", re.I))
TURNAROUNDS = re.compile(
    r"(?:deferred )?(?:turnaround|turnaround and catalyst) (?:cost )?expenditures"
    r"(?: \(excluding (?:variable interest entities \(VIEs\)|VIEs)\)| of DGD)?$", re.I)


def load_receipt(name):
    raw = (ROOT / (name + ".json")).read_bytes()
    return json.loads(raw), DIGEST(raw)


def archive_json(value):
    return ARCHIVE(gzip.compress(json.dumps(value, separators=(",", ":")).encode(), mtime=0))


def read_archive(ref, *, decode=True):
    if not re.fullmatch(r"[0-9a-f]{64}", ref["sha256"]):
        raise ValueError("Invalid original statement archive digest")
    compressed = (STORE / ref["sha256"]).read_bytes()
    if len(compressed) != ref["bytes"] or DIGEST(compressed) != ref["sha256"]:
        raise ValueError("Original statement archive object has changed")
    raw = gzip.decompress(compressed)
    return json.loads(raw) if decode else raw


def column_years(headers, col):
    results = set()
    for left, right, text in (cell for row in headers for cell in row):
        if left <= col < right:
            if YEAR.fullmatch(text):
                results.add(text)
            elif (instant := TABLES["DATE"].search(text)) and instant[3]:
                results.add(instant[3])
    return results


def column_month_days(headers, col):
    return {(TABLES["MONTHS"][match[1].lower()], int(match[2])) for row in headers for left, right, text in row
            if left <= col < right and (match := TABLES["DATE"].search(text))}


def row_label(row):
    return re.sub(r"\s*\([0-9a-z]{1,2}\)$", "", row[0][2], flags=re.I).rstrip(":").strip()


def matching_rows(table, pattern):
    return [(index, row) for index, row in enumerate(table) if row and pattern.fullmatch(row_label(row))]


def original_value(row, column, next_year, aligned=False):
    amounts = row[1:]
    candidates = [(shown, left, printed) for index, (left, right, _) in enumerate(amounts)
                  if (column < right and left < next_year or aligned and left + 1 == column)
                  and (parsed := TABLES["number"](amounts, index)) is not None
                  for shown, printed in [parsed]]
    return candidates[0] if len(candidates) == 1 else None


def dated_columns(table, stop, period_end):
    headers = table[:stop]
    cells = [text for row in headers for _, _, text in row]
    if any(PERIOD_OTHER.search(text) or NONSTATEMENT.search(text) for text in cells):
        return []
    has_annual = any(ANNUAL.search(text) for text in cells)
    aligned_years = [(left, right, text) for row in headers for left, right, text in row if YEAR.fullmatch(text)]
    if not has_annual and len({text for _, _, text in aligned_years}) < 2:
        return []
    scales = {MULTIPLIER[word] for text in cells if (match := SCALE.search(text))
              for word in MULTIPLIER if word in match[0].lower()}
    if len(scales) > 1:
        return []
    positions = []
    month_day = tuple(map(int, period_end[5:].split("-")))
    for left, right, text in aligned_years:
        shown = column_month_days(headers, left)
        if text == period_end[:4] and column_years(headers, left) == {text} and (not shown or shown == {month_day}):
            positions.append((left, right, next(iter(scales), None)))
    if positions:
        return list(dict.fromkeys(positions))
    if has_annual:
        for row in headers:
            for left, right, text in row:
                match = TABLES["DATE"].search(text)
                if match and match[3]:
                    ending = f"{match[3]}-{TABLES['MONTHS'][match[1].lower()]:02}-{int(match[2]):02}"
                    if ending == period_end and column_years(headers, left) == {period_end[:4]}:
                        positions.append((left, right, next(iter(scales), None)))
    return list(dict.fromkeys(positions))


def exact_anchor(number, printed_scale, facts):
    scales = [printed_scale] if printed_scale else [1, 1000, 1000000, 1000000000]
    candidates = {(fact["unit"], fact["start"], fact["value"], scale)
                  for fact in facts for scale in scales if number * scale == fact["value"]}
    return candidates.pop() if len(candidates) == 1 else None


def amount_trace(candidate, anchor, ordinal, row, label):
    value, col, printed = candidate
    unit, start, _, scale = anchor
    return {"value": int(value * scale), "unit": unit, "start": start, "table": ordinal,
            "row": row + 1, "column": col + 1, "printed": printed, "label": label, "scale": scale}


def operating_rows(table, ordinal, year_end, facts):
    income = matching_rows(table, OPERATING)
    pretax = matching_rows(table, PRETAX)
    net = matching_rows(table, NET)
    sales = matching_rows(table, REVENUE)
    if not sales or len(income) != 1 or len(pretax) != 1 or not net:
        return []
    income_at, income_row = income[0]
    if not income_at < pretax[0][0] < max(i for i, _ in net):
        return []
    results = []
    for sale_at, sale_row in sales:
        if sale_at >= income_at:
            continue
        for left, right, scale in dated_columns(table, sale_at, year_end):
            sale = original_value(sale_row, left, right, aligned=True)
            op = original_value(income_row, left, right, aligned=True)
            before_tax = original_value(pretax[0][1], left, right, aligned=True)
            if sale is None or op is None or before_tax is None or sale[0] <= 0:
                continue
            if not any(original_value(row, left, right, aligned=True) for i, row in net if i > pretax[0][0]):
                continue
            anchor = exact_anchor(sale[0], scale, facts["revenue"])
            if not anchor:
                continue
            operating_tags = {tag["value"] for tag in facts["operatingIncome"] if (tag["unit"], tag["start"]) == anchor[:2]}
            if (op[0] * anchor[3] != int(op[0] * anchor[3])
                    or operating_tags and operating_tags != {op[0] * anchor[3]}):
                continue
            results.append({
                "revenue": amount_trace(sale, anchor, ordinal, sale_at, sale_row[0][2]),
                "operatingIncome": amount_trace(op, anchor, ordinal, income_at, income_row[0][2]),
                "operatingIncomeTagAgrees": bool(operating_tags),
            })
    return results


def investment_rows(table, ordinal, year_end, facts):
    sections = {key: [(i, row) for i, row in matching_rows(table, pattern) if len(row) > 1]
                for key, pattern in CASH_SECTIONS.items()}
    if any(len(rows) != 1 for rows in sections.values()):
        return []
    (operating_at, operating), (investing_at, _), (financing_at, _) = (rows[0] for rows in sections.values())
    if not operating_at < investing_at < financing_at:
        return []
    investing_rows = [(i, table[i]) for i in range(operating_at + 1, investing_at) if table[i]]
    expenditures = [(i, row) for i, row in investing_rows if CAPEX.fullmatch(row_label(row))]
    if not expenditures:
        for index, (i, row) in enumerate(investing_rows[:-3]):
            heading, *parts = investing_rows[index + 1:index + 4]
            if (NON_VIE_CAPEX.fullmatch(row_label(row)) and VIE_CAPEX_BLOCK.fullmatch(row_label(heading[1]))
                    and all(pattern.fullmatch(row_label(part[1])) for pattern, part in zip(VIE_CAPEX_ROWS, parts))):
                expenditures = [(i, row), *parts]
                break
    if len(expenditures) not in (1, 3):
        return []
    turnaround_rows = [(i, row) for i, row in investing_rows if TURNAROUNDS.fullmatch(row_label(row))]
    results = []
    # Only consider the table header, before the statement's figures start.
    headings_end = next((i for i, row in enumerate(table) if len(row) > 1 and
                        not any(ANNUAL.search(cell) or YEAR.fullmatch(cell) for _, _, cell in row)
                        and any(TABLES["number"](row[1:], j) is not None for j in range(len(row) - 1))), operating_at)
    for left, right, scale in dated_columns(table, headings_end, year_end):
        cash = original_value(operating, left, right, aligned=True)
        costs = [original_value(row, left, right, aligned=True) for _, row in expenditures]
        if cash is None or any(cost is None or cost[0] > 0 for cost in costs):
            continue
        anchor = exact_anchor(cash[0], scale, facts["operatingCashFlow"])
        if not anchor:
            continue
        value = -sum(cost[0] for cost in costs) * anchor[3]
        reported = {f["value"] for f in facts["ordinaryCapex"] if (f["unit"], f["start"]) == anchor[:2]}
        if value != int(value) or reported and reported != {value}:
            continue
        cash_trace = amount_trace(cash, anchor, ordinal, operating_at, operating[0][2])
        traces = [amount_trace(cost, anchor, ordinal, at, row[0][2]) for cost, (at, row) in zip(costs, expenditures)]
        turned = []
        for at, row in turnaround_rows:
            cost = original_value(row, left, right, aligned=True)
            if cost is not None and cost[0] <= 0:
                turned.append(amount_trace(cost, anchor, ordinal, at, row[0][2]))
        results.append({"operatingCashFlow": cash_trace,
                        "grossInvestmentOutflow": {"value": int(value), "unit": anchor[0], "start": anchor[1], "components": traces},
                        "separatelyReportedTurnaroundOutflows": turned,
                        "ordinaryInvestmentTagAgrees": bool(reported)})
    return results


def distinct_readings(rows, fields):
    values = {tuple((row[field]["unit"], row[field]["start"], row[field]["value"]) for field in fields) for row in rows}
    if len(values) == 1:
        highest_evidence = max(rows, key=lambda row: sum(value is True for value in row.values()))
        return {"status": "reconciled", **highest_evidence}
    return {"status": "conflicting-original-statements" if values else "no-reconciled-original-statement",
            **({"candidates": rows} if values else {})}


def reconcile_one(item):
    record, document = item
    filing, financials = record["filing"], record["financials"]
    if not document.get("html"):
        missing = {"status": document["status"]}
        return filing["accession"], {"filing": filing, "operating": missing, "investment": missing}
    raw = read_archive(document["html"], decode=False)
    if DIGEST(raw) != document["htmlSha256"]:
        raise ValueError(f"Archived HTML differs from the original annual filing: {filing['accession']}")
    tables = ALIGNED["aligned_tables"](type("Parser", (), TABLES), raw)
    operating, investment = [], []
    for ordinal, table in enumerate(tables, 1):
        operating.extend(operating_rows(table, ordinal, filing["periodEnd"], financials))
        investment.extend(investment_rows(table, ordinal, filing["periodEnd"], financials))
    return filing["accession"], {
        "filing": filing,
        "operating": distinct_readings(operating, ("revenue", "operatingIncome")),
        "investment": distinct_readings(investment, ("operatingCashFlow", "grossInvestmentOutflow")),
    }


def inputs():
    freeze, freeze_sha = load_receipt(FREEZE)
    notes, notes_sha = load_receipt(NOTE_SCREEN)
    if freeze["mode"] != "freeze" or notes["formationFreezeSha256"] != freeze_sha:
        raise ValueError("The annual statement sources use different formation histories")
    histories = read_archive(freeze["detail"])
    filings, targets = {}, {}
    for formation in histories:
        decision = datetime.fromisoformat(formation["decisionAt"].replace("Z", "+00:00"))
        for history in formation["histories"]:
            if not history["consecutive"]:
                continue
            cik = history["issuer"]["cik"]
            for row in history["annuals"]:
                filing = row["filing"]
                access, source = filing["accession"], filing["source"]
                url = NOTES["SEC_FILING"].fullmatch(source)
                if (not url or url[1].zfill(10) != cik or url[2] != access.replace("-", "")
                        or filing["form"] != "10-K" or filing["filed"] >= decision.date().isoformat()
                        or datetime.fromisoformat(filing["acceptedAt"].replace("Z", "+00:00")) >= decision):
                    raise ValueError(f"Annual filing is outside the frozen decision context: {access}")
                target = {"cik": cik, **filing}
                if targets.setdefault(access, target) != target or filings.setdefault(access, row) != row:
                    raise ValueError(f"Frozen original annual filing or statement values vary: {access}")
    return histories, filings, targets, notes, {FREEZE: freeze_sha, NOTE_SCREEN: notes_sha}


def intake(targets, previous, data):
    if set(data) != set(targets):
        raise ValueError("Statement intake must cover exactly the registered original annual filings")
    documents = {}
    for access, target in sorted(targets.items()):
        source = data[access]
        if any(source.get(field) != value for field, value in target.items()):
            raise ValueError(f"Archived statement intake differs from the frozen filing: {access}")
        if source.get("html") and (earlier := previous.get(access)) and earlier.get("htmlSha256") != source["htmlSha256"]:
            raise ValueError(f"Latest annual filing changed since its sustaining disclosure review: {access}")
        documents[access] = {field: source[field] for field in ("status", "html", "htmlSha256", "httpStatus") if field in source}
        if not source.get("html"):
            documents[access]["status"] = f"original-{source['status']}"
    return documents


def coverage(histories, results):
    output = []
    for formation in histories:
        counts, rows = Counter(), []
        for history in formation["histories"]:
            selected = [results[row["filing"]["accession"]] for row in history["annuals"]] if history["consecutive"] else []
            revenue = [row["operating"]["revenue"] for row in selected if row["operating"]["status"] == "reconciled"]
            investment = [row["investment"]["grossInvestmentOutflow"] for row in selected
                          if row["investment"]["status"] == "reconciled"]
            income = len(revenue) == len(selected) and len({row["unit"] for row in revenue}) == 1
            spending = len(investment) == len(selected) and len({row["unit"] for row in investment}) == 1
            joint = income and spending and all((sale["unit"], sale["start"]) == (cost["unit"], cost["start"])
                                                for sale, cost in zip(revenue, investment))
            checks = {"filedOperatingMargins": income, "filedGrossInvestment": spending,
                      "jointOriginalOperatingMarginsAndGrossInvestment": joint}
            counts.update({label: bool(result) for label, result in checks.items()})
            counts["distinctIssuers"] += 1
            counts["baselineTaggedMargins"] += history["completeMargins"]
            counts["baselineTaggedOrdinaryInvestment"] += history["completeOrdinaryCapex"]
            counts["baselineTaggedJoint"] += history["completeJoint"]
            rows.append({"issuer": history["issuer"], "consecutiveOriginalAnnuals": history["consecutive"], **checks,
                         "accessions": [row["filing"]["accession"] for row in selected]})
        output.append({"decisionAt": formation["decisionAt"], "counts": dict(counts), "histories": rows})
    return output


def replay(args):
    histories, filings, targets, notes, hashes = inputs()
    if args.source_receipt:
        receipt = json.loads(args.source_receipt.read_bytes())
        if receipt["dependencySha256"] != hashes:
            raise ValueError("Statement replay dependencies differ from the frozen sources")
        documents = read_archive(receipt["documents"])
    else:
        earlier = read_archive(notes["detail"])
        data = (json.loads(args.intake.read_bytes()) if args.intake else
                NOTES["collect"](targets, args.directory, args.download, args.max_cache_mib))
        documents = intake(targets, earlier, data)
    if set(documents) != set(filings):
        raise ValueError("The original statement archive differs from the historical filing roster")
    with ProcessPoolExecutor(max_workers=args.workers) as pool:
        results = dict(pool.map(reconcile_one, ((filings[key], documents[key]) for key in sorted(filings)), chunksize=4))
    formations = coverage(histories, results)
    raw_counts = {kind: dict(sorted(Counter(row[kind]["status"] for row in results.values()).items()))
                  for kind in ("operating", "investment")}
    return {"schemaVersion": 1, "mode": "cyclical-original-annual-statement-review", "dependencySha256": hashes,
            "policy": "Require a dated full income or cash-flow statement with a same-filing consolidated monetary anchor. "
                      "Preserve original operating rows and investing cash outflows. Gross property investment remains "
                      "separate from verified maintenance or sustaining spending and from a comparable business route.",
            "sourceCodeSha256": {path.name: DIGEST(path.read_bytes()) for path in (
                HERE, HERE.with_name("valuation-research-cyclical-notes.py"),
                HERE.with_name("read-valuation-bank-earnings-tables.py"), HERE.with_name("read-valuation-bank-common-equity.py"))},
            "uniqueOriginalFilings": len(documents), "originalFilingsArchived": sum(bool(pin.get("html")) for pin in documents.values()),
            "annualStatementStatusCounts": raw_counts,
            "formations": [{key: formation[key] for key in ("decisionAt", "counts")} for formation in formations],
            "documents": archive_json(documents), "detail": archive_json({"statements": results, "formations": formations})}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, default=Path(".valuation-backtest/cyclical/statement-annuals"))
    parser.add_argument("--source-receipt", type=Path)
    parser.add_argument("--intake", type=Path)
    parser.add_argument("--download", action="store_true")
    parser.add_argument("--max-cache-mib", type=int, default=410)
    parser.add_argument("--workers", type=int, choices=(1, 2, 3, 4), default=3)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    result = replay(args)
    with args.output.open("x") as handle:
        json.dump(result, handle, indent=2)
        handle.write("\n")
    print(json.dumps(result["annualStatementStatusCounts"], indent=2))
