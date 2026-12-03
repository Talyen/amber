"""Bridge the frozen bank equity paths with interim filing endpoints."""

import argparse
from collections import Counter
from datetime import date
from functools import lru_cache
import importlib.util
import json
from pathlib import Path
import re


HERE = Path(__file__).resolve()
SPEC = importlib.util.spec_from_file_location("bank_equity", HERE.with_name("valuation-research-bank-equity-rollforward.py"))
EQUITY = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(EQUITY)
SOURCE = EQUITY.SOURCE
ANNUAL = "bank-equity-rollforward-receipt"
INTERIM = "bank-interim-equity-receipt"
RECOVERED = "bank-tangible-recovery-receipt"
ACQUISITIONS = "bank-expanded-acquisition-receipt"
EARLIER_RECOVERED_EQUITY = "bank-recovered-equity-rollforward-receipt"
TANGIBLE_SCOPE = "bank-tangible-supplement-receipt"
ACCOUNTING_SCOPE = "bank-filing-scope-recovery-receipt"
COMMON_FOLLOWUP = "bank-common-equity-followup-receipt"
FILING_SCOPE = "bank-filing-scope-equity-rollforward-receipt"
EWBC_RESTATEMENT = ("0001069157-15-000005", "0001069157-16-000092")
HEADING = re.compile(EQUITY.STATEMENT.pattern + r"(?:\s*[-–—]?\s*\(?(?:unaudited|continued)\)?)?(?:\s*[-–—])?", re.I)
CASH_FLOW = re.compile(EQUITY.CASH_FLOW.pattern + r"(?:\s*[-–—]?\s*\(?unaudited\)?)?", re.I)
MONTH_NAMES = {1: "January", 3: "March", 6: "June", 9: "September", 12: "December"}
MONTH = "|".join(MONTH_NAMES.values())
BALANCE = re.compile(rf"balances?(?:,| at| as of| on)? (?:{MONTH}) \d{{1,2}},? \d{{4}}:?", re.I)
OPEN = re.compile(r"(?:balance|total .{2,25} equity) at beginning of period", re.I)
CLOSE = re.compile(r"(?:balance|total .{2,25} equity) at end of period", re.I)
QUARTER = {"03": "three", "06": "six", "09": "nine"}
PARENT_EQUITY_HEADING = re.compile(r"total(?:common)?(?:shareholders|stockholders)[’']?equity", re.I)
STATEMENT_EXHIBITS = {
    "0000708955-15-000009": "q4201410-kexhibit13.htm",
    "0000708955-16-000103": "q4201510-kexhibit13.htm",
    "0000708955-17-000016": "q4201610-kexhibit13.htm",
    "0000708955-18-000037": "q4201710-kexhibit13.htm",
    "0000708955-19-000020": "a201810-kexhibit13.htm",
}


def date_matches(label, day):
    shown = date.fromisoformat(day)
    if not re.search(rf"\b{MONTH_NAMES[shown.month]} {shown.day},? {shown.year}\b", label, re.I):
        return False
    return bool(BALANCE.fullmatch(label))


def interim_candidates(blocks, period):
    year = int(period[:4])
    expected_months = QUARTER[period[5:7]]
    for index, block in enumerate(blocks):
        if not HEADING.fullmatch(block):
            continue
        section = []
        for next_block in blocks[index + 1:index + 1_200]:
            if HEADING.fullmatch(next_block) or CASH_FLOW.fullmatch(next_block):
                break
            section.append(next_block)
        rows = EQUITY.rows_of(section, allow_surrounding_text=True)
        for row_index, (label, values) in enumerate(rows):
            if not values:
                continue
            if date_matches(label, f"{year - 1}-12-31") or date_matches(label, f"{year}-01-01"):
                for end_index in range(row_index + 1, len(rows)):
                    finish = rows[end_index][0]
                    if date_matches(finish, period):
                        yield rows[:row_index], rows[row_index:end_index + 1], False
                        break
                    if date_matches(finish, f"{year - 1}-12-31") or date_matches(finish, f"{year}-01-01"):
                        break
            if OPEN.fullmatch(label):
                header = [label for label, _ in rows[:row_index]]
                month = MONTH_NAMES[int(period[5:7])]
                explicit_ytd = next((n for n, line in reversed(list(enumerate(header)))
                                     if re.match(rf"{expected_months} months ended", line, re.I)), None)
                if explicit_ytd is None:
                    continue
                header_dates = " ".join(header[explicit_ytd:])
                if not re.search(rf"\b{month} (?:30|31),?", header_dates, re.I):
                    continue
                following = next((n for n in range(row_index + 1, len(rows))
                                  if OPEN.fullmatch(rows[n][0]) or CLOSE.fullmatch(rows[n][0])), None)
                if following is not None and CLOSE.fullmatch(rows[following][0]):
                    yield rows[:row_index], rows[row_index:following + 1], len(values) == 2


def interim_statement(blocks, period, parent_open, parent_close, tagged_income, *, net_earnings_alias=False):
    blocks = [clean for block in blocks if (clean := block.replace("\u200b", "").replace("\ufeff", "").strip())]
    headings = []
    for block in blocks:
        if headings and HEADING.fullmatch(" ".join((headings[-1], block))):
            headings[-1] += " " + block
        else:
            headings.append(block)
    results = []
    for preceding, rows, comparative in interim_candidates(headings, period):
        opening = rows[0][1]
        closing = EQUITY.without_page_number(opening, rows[-1][1])
        if not opening:
            continue
        if len(opening) != len(closing):
            continue
        header = [label for label, _ in preceding]
        column = 0 if comparative else EQUITY.parent_column(header, len(opening))
        for scale in (1, 1_000, 1_000_000):
            if opening[column] * scale == parent_open and closing[column] * scale == parent_close:
                result = EQUITY.reconcile_rows(rows, parent_open, parent_close, tagged_income, scale,
                                               len(opening) - column, period_balance=BALANCE,
                                               current_column=0 if comparative else None,
                                               comprehensive_columns=bool(EQUITY.COMPONENTS.search(" ".join(header))),
                                               net_earnings_alias=net_earnings_alias)
                results.append(result)
    unique = {json.dumps(row, sort_keys=True): row for row in results if row["status"] == "reconciled"}
    if len(unique) == 1:
        return next(iter(unique.values()))
    return {"status": "conflicting-equity-statement-paths" if unique else "unreconciled-interim-equity",
            "candidates": results}


def table_statement(tables, period, parent_open, parent_close, tagged_income, *, scope=False):
    prior = f"{int(period[:4]) - 1}-12-31"
    start = f"{period[:4]}-01-01"
    solutions = {}
    for table_number, table in enumerate(tables, 1):
        headers = table[:6]
        header_cells = [(left, right, label, "".join(label.casefold().split())) for row in headers for left, right, label in row]
        retained = [(left, right) for left, right, _, key in header_cells if key == "retainedearnings" or scope and key == "undividedprofits"]
        if not retained:
            continue
        roles = [(left, right, label) for left, right, label, key in header_cells
                 if PARENT_EQUITY_HEADING.fullmatch(key) or scope and key == "total"]
        oci = [(left, right) for left, right, _, key in header_cells if key.startswith("accumulatedothercomprehensive")]

        def amounts(row, start, finish):
            return [parsed[0] for i, (left, right, text) in enumerate(row[1:]) if start <= left < right <= finish
                    and text != ")" and (parsed := SOURCE.TABLES.number(row[1:], i)) is not None]

        for left, right, heading in roles:
            rows, splits = [], []
            for row_number, row in enumerate(table, 1):
                if not row or row[0][0] >= left:
                    continue
                label, values = row[0][2], amounts(row, left, right)
                if scope and len(values) == 1 and len(retained) == len(oci) == 1 and EQUITY.COMPREHENSIVE_SUBTOTAL.fullmatch(label):
                    earnings, comprehensive = amounts(row, *retained[0]), amounts(row, *oci[0])
                    if len(earnings) == len(comprehensive) == 1 and earnings[0] + comprehensive[0] == values[0]:
                        splits.append((len(rows), row_number, label, earnings[0], comprehensive[0]))
                        rows.extend([("Net income", earnings), ("Other comprehensive income", comprehensive)])
                        continue
                rows.append((label, values))
            for scale in (1, 1_000, 1_000_000):
                begin = next((i for i, (label, values) in enumerate(rows) if
                              (date_matches(label, prior) or date_matches(label, start)) and
                              len(values) == 1 and values[0] * scale == parent_open), None)
                if begin is None:
                    continue
                end = next((i for i in range(begin + 1, len(rows)) if date_matches(rows[i][0], period)), None)
                if (end is None or len(rows[end][1]) != 1 or rows[end][1][0] * scale != parent_close or
                        any(len(row[1]) > 1 for row in rows[begin:end])):
                    continue
                segment = [(label, [int(amount) for amount in values]) for label, values in rows[begin:end + 1]
                           if all(amount == amount.to_integral_value() for amount in values)]
                if len(segment) != end - begin + 1:
                    continue
                result = EQUITY.reconcile_rows(segment, parent_open, parent_close, tagged_income, scale, 1,
                                               period_balance=BALANCE, net_earnings_alias=scope)
                if result["status"] == "reconciled":
                    result["sourceColumn"] = {"table": table_number, "heading": heading, "start": left, "end": right}
                    additions = [{"row": row, "label": label, "netIncomeUsd": int(earnings * scale),
                                  "otherComprehensiveIncomeUsd": int(comprehensive * scale)}
                                 for at, row, label, earnings, comprehensive in splits if begin < at < end]
                    if additions:
                        result["filedComprehensiveIncomeComponents"] = additions
                    signature = json.dumps(result["movements"], sort_keys=True)
                    solutions.setdefault(signature, result)
    return next(iter(solutions.values())) if len(solutions) == 1 else None


def span_movements(fiscal_years, start_ytd, end_ytd, restatement=None):
    """Subtract the formation YTD, add the endpoint YTD, and close annual seams."""
    if any(part["status"] != "reconciled" for part in [start_ytd, *fiscal_years, end_ytd]):
        return None
    alignment = [EQUITY.precision_join(start_ytd, fiscal_years[0], "openingParentEquityUsd")]
    transitions = []
    for before, after in zip(fiscal_years, [*fiscal_years[1:], end_ytd]):
        boundary = EQUITY.precision_join(before, after)
        if (boundary is False and restatement
                and (before["accession"], after["accession"]) == EWBC_RESTATEMENT
                and before["closingParentEquityUsd"] == restatement["asPreviouslyReportedParentEquityUsd"]
                and after["openingParentEquityUsd"] == restatement["asRevisedParentEquityUsd"]):
            transitions.append(restatement)
            boundary = None
        alignment.append(boundary)
    if any(seam is False for seam in alignment):
        return None
    totals = Counter()
    residual = 0
    for sign, part in [(-1, start_ytd), *((1, row) for row in fiscal_years), (1, end_ytd)]:
        for movement in part["movements"]:
            totals[movement["category"]] += sign * movement["amountUsd"]
        residual += sign * part["unallocatedPresentationResidualUsd"]
    if transitions:
        totals["accountingTransitions"] += sum(row["amountUsd"] for row in transitions)
    return {"status": "reconciled", "openingParentEquityUsd": start_ytd["closingParentEquityUsd"],
            "closingParentEquityUsd": end_ytd["closingParentEquityUsd"],
            "movements": [{"category": category, "amountUsd": amount} for category, amount in sorted(totals.items())],
            "unallocatedPresentationResidualUsd": residual,
            **({"filingPrecisionAlignment": [seam for seam in alignment if seam]} if any(alignment) else {}),
            **({"filedRetrospectiveAccountingSeams": transitions} if transitions else {})}


def ewbc_restatement(company, before, after, source):
    prior, revised = EWBC_RESTATEMENT
    if (before["accession"], after["accession"], before["period"], after["period"]) != (
            prior, revised, "2014-12-31", "2015-12-31"):
        return None
    raw = SOURCE.archived(source["compressedSha256"])
    if SOURCE.digest(raw) != source["originalSha256"]:
        raise ValueError("The original retrospective accounting disclosure changed")
    text = " ".join(SOURCE.NOTES.visible_blocks(raw))
    note = re.search(r"NOTE 9 [—–-] INVESTMENTS IN QUALIFIED AFFORDABLE HOUSING PARTNERSHIPS.{0,12500}?"
                     r"cumulative effect of the retrospective application.{0,650}?"
                     r"\(\$ in thousands\) December 31, 2014 As Previously Reported As Revised "
                     r"Consolidated Balance Sheets:.{0,300}? Retained earnings \$ ([\d,]+) \$ ([\d,]+)",
                     text, re.I)
    if not note:
        return None
    old, new = [int(value.replace(",", "")) * 1_000 for value in note.groups()]
    tagged = [SOURCE.fact_values(company, "RetainedEarningsAccumulatedDeficit", "USD", access, None, before["period"])
              for access in (prior, revised)]
    parent_before, parent_after = before["closingParentEquityUsd"], after["openingParentEquityUsd"]
    if tagged != [{old}, {new}] or new - old != parent_after - parent_before:
        return None
    return {"period": before["period"], "accountingStandard": "ASU 2014-01",
            "asPreviouslyReportedParentEquityUsd": parent_before, "asRevisedParentEquityUsd": parent_after,
            "asPreviouslyReportedRetainedEarningsUsd": old, "asRevisedRetainedEarningsUsd": new,
            "amountUsd": new - old, "earlierAccession": prior, "revisionAccession": revised, "filingNote": "9",
            "source": source}


def additional_cohorts(tangible_scope, accounting_scope, earlier):
    already_bridged = {(row["decisionAt"], row["cik"]) for row in json.loads(SOURCE.archived(earlier["detail"]))}
    cohorts, seen = {}, set()
    for receipt in (tangible_scope, accounting_scope):
        for group in json.loads(SOURCE.archived(receipt["detail"])):
            decision = group["decisionAt"]
            cases = cohorts.setdefault(decision, {"decisionAt": decision, "cases": []})["cases"]
            for case in group["cases"]:
                if not case["additionalMatchedHistory"]:
                    continue
                identity = decision, case["cik"]
                if identity in seen or identity in already_bridged:
                    raise ValueError(f"Duplicate new roll-forward history for {identity}")
                seen.add(identity)
                sides = {}
                for side in ("formation", "target"):
                    original = case[side]
                    if "tangible" in original:
                        if original["earnings"]["trailingCommonEarnings"] is None:
                            raise ValueError(f"Missing trailing earnings for {identity} {side}")
                        sides[side] = {**{field: original[field] for field in ("filing", "commonBook", "fiscalShares")},
                                       **original["tangible"]}
                    else:
                        sides[side] = original
                    if sides[side]["status"] != "reconciled":
                        raise ValueError(f"Unclosed tangible-equity endpoint for {identity} {side}")
                cases.append({**case, **sides})
    combined = tangible_scope["additionalMatchedHistories"] + accounting_scope["additionalMatchedHistories"]
    if len(seen) != combined:
        raise ValueError("New matched histories differ from the roll-forward input")
    return list(cohorts.values()), combined


def load_table_reader(filename):
    spec = importlib.util.spec_from_file_location(filename, HERE.with_name(filename + ".py"))
    reader = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(reader)
    return reader


def parent_equity_anchor(company, access, period, allow_consolidated):
    direct = SOURCE.fact_values(company, "StockholdersEquity", "USD", access, None, period)
    if len(direct) == 1:
        return int(next(iter(direct))), "StockholdersEquity", False
    if allow_consolidated and not direct:
        total = SOURCE.fact_values(company, "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest",
                                   "USD", access, None, period)
        minority = SOURCE.fact_values(company, "MinorityInterest", "USD", access, None, period)
        if len(total) == 1 and len(minority) <= 1:
            amount = next(iter(total))
            return (int(amount - next(iter(minority), 0)),
                    "consolidated equity minus tagged noncontrolling equity" if minority
                    else "consolidated equity with a printed zero noncontrolling balance",
                    not minority)
    raise ValueError(f"Expected one tagged StockholdersEquity in {access} for None–{period}")


def run(args):
    dependencies = {}
    supplement = getattr(args, "filing_supplement", False)
    scope = getattr(args, "filing_scope", False) or supplement
    recovered = args.recovered or scope

    def receipt(name):
        data, dependencies[name] = SOURCE.receipt(name)
        return data

    tangible = receipt(EQUITY.TANGIBLE)
    fundamentals = receipt(EQUITY.FUNDAMENTALS)
    amortization = receipt(EQUITY.AMORTIZATION)
    annual = receipt(ANNUAL)
    if annual["dependencySha256"] != {name: dependencies[name] for name in annual["dependencySha256"]}:
        raise ValueError("The annual and interim archives use different freeze receipts")
    known = {}
    for ref in (tangible["documents"], amortization["documents"], annual["sources"]):
        known.update(json.loads(SOURCE.archived(ref)))
    if scope:
        tangible_scope, accounting_scope, prior, earlier, followup = (receipt(name) for name in (
            TANGIBLE_SCOPE, ACCOUNTING_SCOPE, INTERIM, EARLIER_RECOVERED_EQUITY, COMMON_FOLLOWUP))
        if (accounting_scope["dependencySha256"][TANGIBLE_SCOPE] != dependencies[TANGIBLE_SCOPE]
                or accounting_scope["underlyingFollowupSha256"] != dependencies[COMMON_FOLLOWUP]
                or any(dependencies.get(name) != sha for name, sha in prior["dependencySha256"].items())):
            raise ValueError("The added accounting histories differ from the frozen equity source evidence")
        for ref in (prior["sources"], earlier["sources"], accounting_scope["documents"]):
            known.update(json.loads(SOURCE.archived(ref)))
        known.update(tangible_scope["restoredOriginals"])
        cohorts, expected_recovered = additional_cohorts(tangible_scope, accounting_scope, earlier)
    elif args.recovered:
        revised = receipt(RECOVERED)
        prior = receipt(INTERIM)
        acquisitions = receipt(ACQUISITIONS)
        if (revised["dependencySha256"][EQUITY.TANGIBLE] != dependencies[EQUITY.TANGIBLE] or
                acquisitions["dependencySha256"][RECOVERED] != dependencies[RECOVERED] or
                any(dependencies[name] != sha for name, sha in prior["dependencySha256"].items())):
            raise ValueError("The recovered cohort differs from the frozen prior source evidence")
        known.update(json.loads(SOURCE.archived(prior["sources"])))
        for pin in json.loads(SOURCE.archived(acquisitions["sources"])).values():
            access = "-".join(re.fullmatch(r"(\d{10})(\d{2})(\d{6})", pin["source"].split("/")[-2]).groups())
            known.setdefault(access, pin)
        cohorts = json.loads(SOURCE.archived(revised["detail"]))
        expected_recovered = revised["additionalMatchedHistories"]
    else:
        cohorts = json.loads(SOURCE.archived(tangible["detail"]))
    if supplement:
        if args.source_receipt:
            raise ValueError("The supplement uses the checked-in filing-scope source receipt")
        equity_tables = load_table_reader("read-valuation-bank-equity-table")
        aligned = load_table_reader("read-valuation-bank-common-equity")
        hashes = dict(dependencies)
        replay = receipt(FILING_SCOPE)
        if replay["dependencySha256"] != hashes:
            raise ValueError("The supplement differs from the frozen equity inputs")
    else:
        replay = json.loads(args.source_receipt.read_text()) if args.source_receipt else None
    if replay and not supplement and replay["dependencySha256"] != dependencies:
        raise ValueError("The quarterly rollforward dependencies changed")
    replay_sources = json.loads(SOURCE.archived(replay["sources"])) if replay else {}
    sources, needed = {}, {}

    @lru_cache(maxsize=6)
    def issuer(cik):
        records = fundamentals["sources"][cik]
        original = json.loads(SOURCE.archived(records["facts.json.gz"]))
        if int(original["cik"]) != int(cik):
            raise ValueError(f"Company Facts issuer mismatch: {cik}")
        return EQUITY.ACQUISITIONS.catalog(records), original["facts"]["us-gaap"]

    @lru_cache(maxsize=None)
    def read_statement(cik, access, period, url, annual_filing):
        _, company = issuer(cik)
        pin = replay_sources.get(access) if replay else known.get(access)
        if args.list_needed:
            if not pin and not (args.directory / (access + ".html.gz")).exists():
                needed[access + ".html.gz"] = url
            if exhibit := STATEMENT_EXHIBITS.get(access):
                if (not pin or "incorporatedExhibit" not in pin) and not (args.directory / f"{access}.{exhibit}.gz").exists():
                    needed[f"{access}.{exhibit}.gz"] = url.rsplit("/", 1)[0] + "/" + exhibit
            return {"accession": access, "period": period, "status": "source-list-only"}
        if pin:
            raw = SOURCE.archived(pin["compressedSha256"])
        elif scope and (replay or not (args.directory / (access + ".html.gz")).exists()):
            return {"status": "original-filing-body-unavailable", "accession": access, "period": period}
        elif replay:
            raise ValueError(f"Missing archived periodic source: {access}")
        else:
            raw, checksum = SOURCE.stage_html(args.directory / (access + ".html.gz"))
            pin = {"source": url, "originalSha256": SOURCE.digest(raw), "compressedSha256": checksum}
        if pin["source"] != url or pin["originalSha256"] != SOURCE.digest(raw):
            raise ValueError(f"Original filing content differs: {access}")
        sources[access] = {key: pin[key] for key in ("source", "originalSha256", "compressedSha256")}
        if exhibit := STATEMENT_EXHIBITS.get(access):
            exhibit_url = url.rsplit("/", 1)[0] + "/" + exhibit
            proof = pin.get("incorporatedExhibit")
            if proof:
                raw = SOURCE.archived(proof["compressedSha256"])
            elif replay:
                raise ValueError(f"Missing incorporated statement: {access} {exhibit}")
            else:
                raw, checksum = SOURCE.stage_html(args.directory / f"{access}.{exhibit}.gz")
                proof = {"source": exhibit_url, "originalSha256": SOURCE.digest(raw), "compressedSha256": checksum}
            if proof["source"] != exhibit_url or proof["originalSha256"] != SOURCE.digest(raw):
                raise ValueError(f"Incorporated exhibit content differs: {access}")
            sources[access]["incorporatedExhibit"] = {
                key: proof[key] for key in ("source", "originalSha256", "compressedSha256")
            }
        year = int(period[:4])
        try:
            opened, opening_basis, opening_zero = parent_equity_anchor(
                company, access, f"{year - 1}-12-31", supplement)
            closed, closing_basis, closing_zero = parent_equity_anchor(company, access, period, supplement)
            tag = "NetIncomeLoss"
            first_day = f"{year}-01-01"
            if not SOURCE.fact_values(company, tag, "USD", access, first_day, period):
                tag = ("ProfitLoss" if scope and SOURCE.fact_values(company, "ProfitLoss", "USD", access, first_day, period)
                       else "NetIncomeLossAvailableToCommonStockholdersBasic")
            income = EQUITY.single_fact(company, tag, access, period, first_day)
            if tag == "ProfitLoss":
                minorities = SOURCE.fact_values(company, "NetIncomeLossAttributableToNoncontrollingInterest", "USD",
                                                access, first_day, period)
                if len(minorities) > 1:
                    raise ValueError(f"Conflicting noncontrolling income in {access}")
                if minorities:
                    income -= int(next(iter(minorities)))
                    tag = "ProfitLoss less NetIncomeLossAttributableToNoncontrollingInterest"
        except ValueError as error:
            return {"status": "unresolved-exact-anchors", "reason": str(error), "accession": access, "period": period}
        if opening_zero or closing_zero:
            result = {"status": "consolidated-equity-requires-printed-zero-noncontrolling-balance"}
        else:
            blocks = SOURCE.NOTES.visible_blocks(raw)
            result = EQUITY.annual_statement(blocks, year, opened, closed, income, net_earnings_alias=scope) if annual_filing else (
                interim_statement(blocks, period, opened, closed, income, net_earnings_alias=scope))
            if recovered and result["status"] != "reconciled":
                result = table_statement(SOURCE.TABLES.FilingTables(raw).tables, period, opened, closed, income, scope=scope) or result
        if supplement and result["status"] != "reconciled":
            observed = equity_tables.table_statement(aligned.aligned_tables(SOURCE.TABLES, raw), SOURCE.TABLES,
                                                      EQUITY, period, opened, closed, income,
                                                      requires_zero_minority=(opening_zero, closing_zero))
            if observed:
                result = {**observed, "sourceReader": "dated-equity-table"}
        if supplement and (opening_basis != "StockholdersEquity" or closing_basis != "StockholdersEquity"):
            result["parentEquityAnchorBasis"] = {"opening": opening_basis, "closing": closing_basis}
        return {"accession": access, "period": period, "taggedIncomeBasis": tag, **result}

    complete, annuals, interims = [], set(), set()
    counts, formations = Counter(), {}
    retrospective = None
    for cohort in cohorts:
        for pair in cohort["cases"]:
            first, last = pair["formation"], pair["target"]
            eligibility = "additionalMatchedHistory" if recovered else "bothBankLinksAndEarnings"
            if not pair[eligibility]:
                continue
            if any(side["status"] != "reconciled" for side in (first, last)):
                continue
            form = first["filing"]["form"]
            if form != last["filing"]["form"] or form not in (("10-K", "10-Q") if recovered else ("10-Q",)):
                continue
            interim = form == "10-Q"
            key = "eligibleInterimPairs" if interim else "eligibleAnnualPairs"
            counts[key] += 1
            cik, fiscal = pair["cik"], []
            catalog, _ = issuer(cik)
            endpoints = [side["filing"] for side in (first, last)]
            start_year, end_year = [int(filing["periodEnd"][:4]) for filing in endpoints]
            if end_year - start_year != 5 or endpoints[0]["periodEnd"][4:] != endpoints[1]["periodEnd"][4:]:
                raise ValueError(f"Frozen interim endpoints are not comparable fiscal dates: {cik}")
            annual_start = start_year if interim else start_year + 1
            for current in range(annual_start, annual_start + 5):
                year_end = f"{current}-12-31"
                firsts = sorted((filed, access, name) for access, (form, period, filed, name) in catalog.items()
                                if form == "10-K" and period == year_end)
                if not firsts:
                    fiscal.append({"status": "no-original-10-k", "period": year_end})
                    continue
                filed, access, name = firsts[0]
                if not interim and current == end_year and access != endpoints[1]["accession"]:
                    raise ValueError(f"Final annual statement differs from the frozen endpoint: {access}")
                folder = access.replace("-", "")
                url = f"https://www.sec.gov/Archives/edgar/data/{int(cik)}/{folder}/{name}"
                if scope and (filed > endpoints[1]["filed"] or
                              not SOURCE.safe_source(cik, {"accession": access, "source": url})):
                    raise ValueError(f"First annual source is outside the frozen outcome filing window: {access}")
                entry = read_statement(cik, access, year_end, url, True)
                fiscal.append({**entry, "filed": filed})
                annuals.add((access, entry["status"]))
            movements = []
            for filing in endpoints if interim else ():
                row = read_statement(cik, filing["accession"], filing["periodEnd"], filing["source"], False)
                movements.append(row)
                interims.add((row["accession"], row["status"]))
            if interim:
                if supplement and cik == "0001069157" and retrospective is None:
                    seam = next(((before, after) for before, after in zip(fiscal, fiscal[1:])
                                 if (before.get("accession"), after.get("accession")) == EWBC_RESTATEMENT), None)
                    if seam and all(item["status"] == "reconciled" for item in seam):
                        retrospective = ewbc_restatement(issuer(cik)[1], *seam, sources[EWBC_RESTATEMENT[1]])
                combined = span_movements(fiscal, *movements,
                                          restatement=retrospective if cik == "0001069157" else None)
                bridge = EQUITY.aggregate([combined], first, last) if combined else None
                if bridge and combined.get("filedRetrospectiveAccountingSeams"):
                    bridge["filedRetrospectiveAccountingSeams"] = combined["filedRetrospectiveAccountingSeams"]
                    counts["fiveYearBridgesWithFiledRetrospectiveSeams"] += 1
            else:
                bridge = EQUITY.aggregate(fiscal, first, last)
            counts["interimEndpointStatementsReconciled"] += sum(row["status"] == "reconciled" for row in movements)
            counts["pairsWithBothInterimEndpointStatements"] += interim and all(row["status"] == "reconciled" for row in movements)
            counts["fiveYearBridgesReconciled"] += bridge is not None
            presentation_differences = ((bridge or {}).get("filingPrecisionAlignment") or
                                        (bridge or {}).get("filedRetrospectiveAccountingSeams")) or any(
                row.get("unallocatedPresentationResidualUsd") or row.get("presentationResidualsWithInterimSubtotals") or
                row.get("presentationResidualsWithComprehensiveSubtotals") or
                row.get("presentationResidualFromSummingQuarterlyIncomeUsd")
                for row in [*fiscal, *movements]
            )
            counts["fiveYearBridgesWithoutPresentationDifferences"] += bridge is not None and not presentation_differences
            coverage = formations.setdefault(cohort["decisionAt"], {key: 0, "fiveYearBridgesReconciled": 0})
            coverage[key] += 1
            coverage["fiveYearBridgesReconciled"] += bridge is not None
            complete.append({"decisionAt": cohort["decisionAt"], "ticker": pair["ticker"], "cik": cik,
                             "formationFiscalToDate": movements[0] if interim else None,
                             "targetFiscalToDate": movements[1] if interim else None,
                             "interveningFiscalYears": fiscal, "tangibleCommonEquityBridge": bridge})
    if args.list_needed:
        return needed
    if recovered and len(complete) != expected_recovered:
        raise ValueError("The source replay does not account for all recovered histories")
    if supplement:
        original = {(row["decisionAt"], row["cik"]): row["tangibleCommonEquityBridge"]
                    for row in json.loads(SOURCE.archived(replay["detail"]))}
        if ({(row["decisionAt"], row["cik"]) for row in complete} != set(original) or any(
                old != row["tangibleCommonEquityBridge"]
                for row in complete if (old := original[row["decisionAt"], row["cik"]]) is not None)):
            raise ValueError("The equity supplement altered a previously reconciled history")
        counts["originalFiveYearBridgesAlreadyReconciled"] = sum(bridge is not None for bridge in original.values())
        counts["additionalFiveYearBridgesReconciled"] = (
            counts["fiveYearBridgesReconciled"] - counts["originalFiveYearBridgesAlreadyReconciled"])
    return {
        "schemaVersion": 1, "mode": ("filing-scope-bank-equity-rollforward-supplement" if supplement else
            "filing-scope-bank-equity-rollforward") if scope else (
            "recovered-bank-equity-rollforward" if args.recovered else "interim-bank-equity-rollforward"),
        "dependencySha256": dependencies,
        "policy": ("Check original annual and fiscal-year-to-date equity statements against the filing's equity and income "
                   "facts. Subtract formation fiscal-year-to-date movements and add the target movements for interim "
                   "endpoints. Keep explicitly rounded filing-precision seams and presentation differences separately. "
                   "Bridge changes in noncommon equity and deducted intangibles using the frozen endpoints." if recovered else
                  "Check both original fiscal-year-to-date equity statements against the filing's equity and income "
                  "facts. Subtract the formation year-to-date movements from five annual statements and add the "
                  "target year-to-date movements. Join only matching annual balances. Carry reported presentation "
                  "residuals and changes in noncommon equity and deducted intangibles separately."),
        "counts": {**counts, "distinctAnnualStatements": len(annuals), "distinctAnnualStatementsReconciled": sum(
              s == "reconciled" for _, s in annuals), "distinctInterimStatements": len(interims),
                   "distinctInterimStatementsReconciled": sum(s == "reconciled" for _, s in interims)},
        "formations": [{"decisionAt": decision, **coverage} for decision, coverage in formations.items()],
        "sources": SOURCE.store(sources), "detail": SOURCE.store(complete),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, default=Path(".valuation-backtest/bank-roster/scope"))
    parser.add_argument("--source-receipt", type=Path)
    cohort = parser.add_mutually_exclusive_group()
    cohort.add_argument("--recovered", action="store_true")
    cohort.add_argument("--filing-scope", action="store_true")
    cohort.add_argument("--filing-supplement", action="store_true")
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--list-needed", action="store_true")
    action.add_argument("--output", type=Path)
    args = parser.parse_args()
    report = run(args)
    if args.list_needed:
        print(json.dumps(report, indent=2))
    else:
        args.output.write_text(json.dumps(report, indent=2) + "\n")
        print(json.dumps(report["counts"], sort_keys=True))
