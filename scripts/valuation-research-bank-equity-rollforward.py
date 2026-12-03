"""Close the included annual bank book paths from original equity statements."""

import argparse
from collections import Counter
import importlib.util
import json
from pathlib import Path
import re


HERE = Path(__file__).resolve()
SPEC = importlib.util.spec_from_file_location("bank_acquisitions", HERE.with_name("valuation-research-bank-acquisitions.py"))
ACQUISITIONS = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(ACQUISITIONS)
SOURCE = ACQUISITIONS.SOURCE
TANGIBLE = ACQUISITIONS.TANGIBLE_NAME
FUNDAMENTALS = ACQUISITIONS.FUNDAMENTALS_NAME
AMORTIZATION = ACQUISITIONS.AMORTIZATION_NAME
STATEMENT = re.compile(
    r"(?:unaudited )?(?:condensed )?(?:consolidated )?statements? of (?:changes in )?"
    r"(?:(?:stockholders|shareholders)[’']? )?equity", re.I,
)
CASH_FLOW = re.compile(r"(?:consolidated )?statements? of cash flows", re.I)
YEAR_BALANCE = re.compile(
    r"(?:balance[s]?(?: at| as of|,| on)? )?december 31, ((?:19|20)\d{2})(?:, as previously reported)?", re.I)
OPENING_SUBTOTAL = re.compile(
    r"(?:balances?(?: at|,)? january 1, \d{4}(?:, adjusted)?|adjusted beginning balance"
    r"|adjusted balance(?: at|,) january 1, \d{4}|total (?:stockholders?|shareholders?)[’']s? equity at beginning of period, as adjusted)", re.I,
)
COMPREHENSIVE_SUBTOTAL = re.compile(r"comprehensive (?:income|loss)(?: \((?:income|loss)\))?", re.I)
INCOME = re.compile(
    r"net (?:income(?: \(loss\))?|\(loss\) income|loss(?: \(income\))?)"
    r"(?: for (?:\d{4}|the year \d{4}|the (?:year|(?:three|six|nine) months) ended [a-z]+ \d{1,2}, \d{4})"
    r"| attributable to .+ and noncontrolling interests?)?", re.I,
)
SIGNED_INTEGER = re.compile(r"[−-]?(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)")
COMPONENTS = re.compile(
    r"retained earnings (?:substantially restricted )?accumulated other comp-?re-?\s*hensive "
    r"(?:\(loss\) income|income(?: \(loss\))?|loss) (?:shares amount )?total(?: stockholders[’'] equity)?", re.I,
)


def rows_of(blocks, *, allow_surrounding_text=False):
    rows = []
    label, parts = None, []
    for block in blocks:
        item = block.replace("$", "").strip()
        if not item:
            continue
        if item in ("—", "–", "-", "(", ")") or SIGNED_INTEGER.fullmatch(item.strip("() ")):
            parts.append(item)
            continue
        if label:
            rows.append((label, monetary_columns(parts, allow_surrounding_text=allow_surrounding_text)))
        label, parts = block, []
    if label:
        rows.append((label, monetary_columns(parts, allow_surrounding_text=allow_surrounding_text)))
    return rows


def monetary_columns(parts, *, allow_surrounding_text=False):
    values = []
    sign = False
    for part in parts:
        if part == "(":
            sign = True
            continue
        if part == ")":
            if not values and not allow_surrounding_text:
                raise ValueError("Closing parenthesis without a filed amount")
            continue
        if part in ("—", "–", "-"):
            values.append(0)
        else:
            negative = sign or part.startswith("(")
            printed = part.replace("−", "-").strip("() ").replace(",", "")
            value = int(printed)
            values.append(-value if negative else value)
        sign = False
    if sign and not allow_surrounding_text:
        raise ValueError("Open parenthesis without a filed amount")
    return values


def movement_type(label, group):
    text = label.casefold()
    if INCOME.fullmatch(label):
        return "filedNetIncome"
    if text.removeprefix("total ").startswith("other comprehensive ") or (text.startswith("change in unrealized gain (loss) on ")
            and text.endswith("net of income taxes")):
        return "otherComprehensiveIncome"
    if "dividend" in text and ("declared" in text or text.startswith(
            ("cash dividend", "dividend", "common stock dividend", "common dividends paid"))):
        if "reinvestment" not in text:
            if "paid" in text:
                return "preferredDividendsPaidAsPosted" if "preferred" in text else "commonDividendsPaidAsPosted"
            return "preferredDividendsDeclared" if "preferred" in text else "commonDividendsDeclared"
    if group.rstrip(":") in ("cash dividends", "cash dividends declared") and re.match(
            r"^(?:common|preferred) stock(?:$|[(,]| at \$)", text):
        return "preferredDividendsDeclared" if text.startswith("preferred") else "commonDividendsDeclared"
    if (text in ("issuance of preferred stock", "purchase of preferred stock") or
            "preferred" in text and re.search(r"\b(?:redemption|issued|offering)\b", text)):
        return "preferredCapitalTransactions"
    if "stock-based compensation plans" in text and "purchase of treasury stock" in text:
        return "otherShareAndCompensationActivity"
    if ("in connection with business combinations" in text and re.search(r"\b(?:stock|warrants)\b", text)
            or re.search(r"\bacquisitions?\b", text) and re.search(r"stock issued|^acquisition of", text)):
        return "equityRecognizedForAcquisitions"
    if text == "stock repurchase excise tax":
        return "stockRepurchaseExciseTax"
    if "repurchase agreement" in text:
        return "stockRepurchaseAgreementSettlements"
    if re.search(r"(?:purchase of (?:\d+ )?treasury (?:stock|shares)|purchase of common stock|repurchase of|retirement of common stock|"
                 r"(?:common|treasury) stock repurchased|treasury stock purchased under|acquired for treasury)", text):
        return "sharesRepurchasedOrRetired"
    if re.search(r"(?:accounting (?:change|principle)|adoption of|cumulative[- ]effect|^(?:fasb )?asu \d)", text):
        return "accountingTransitions"
    if re.search(r"(?:stock[- ]based|share[- ]based|stock option|stock unit|stock award|restricted (?:stock|awards)|"
                 r"non-vested|incentive plans|dividend reinvestment|offering|stock issued|shares issued|stock awarded|"
                 r"issuance of common equity|compensation expense for restricted shares|restricted shares withheld for taxes|"
                 r"equity[- ]based|equity awards|compensation plans|stock compensation|warrant exercises|"
                 r"unvested shares|incentive plan)", text):
        return "otherShareAndCompensationActivity"
    return "otherFiledMovements"


def date_balances(blocks, year):
    markers = [(i, int(match[1])) for i, row in enumerate(blocks) if (match := YEAR_BALANCE.fullmatch(row))]
    for (start, begin), (end, finish) in zip(markers, markers[1:]):
        if (begin, finish) == (year - 1, year):
            after = next((i for i in range(end + 1, len(blocks))
                          if not re.fullmatch(r"[$—–()\d,. −-]+", blocks[i])), len(blocks))
            return start, after
    return None


def without_page_number(opening, closing):
    # A page number may follow the closing row in the flattened filing text.
    if len(closing) == len(opening) + 1 and 0 < closing[-1] < 1_000:
        return closing[:-1]
    return closing


def parent_column(header, width):
    separate_nci = "Total Equity" in header and any(label in header for label in ("Non-", "Noncontrolling Interests"))
    return width - (3 if separate_nci else 1)


def annual_statement(blocks, year, parent_open, parent_close, tagged_income, *, net_earnings_alias=False):
    blocks = [clean for block in blocks if (clean := block.replace("\u200b", "").replace("\ufeff", "").strip())]
    candidates = []
    for idx, block in enumerate(blocks):
        if not STATEMENT.fullmatch(block):
            continue
        window = blocks[idx + 1:idx + 550]
        limit = next((i for i, row in enumerate(window) if CASH_FLOW.fullmatch(row)), len(window))
        bounds = date_balances(window[:limit], year)
        if bounds is not None:
            start, end = bounds
            candidates.append((window[:start], rows_of(window[start:end])))
    solutions = []
    for header, rows in candidates:
        opening = rows[0][1]
        closing = without_page_number(opening, rows[-1][1])
        if not opening or len(opening) != len(closing):
            continue
        column_base = parent_column(header, len(opening))
        for scale in (1, 1_000, 1_000_000):
            if opening[column_base] * scale == parent_open and closing[column_base] * scale == parent_close:
                solutions.append((rows, column_base, scale, bool(COMPONENTS.search(" ".join(header)))))
    if len(solutions) != 1:
        return {"status": "unresolved-parent-equity-column", "candidates": len(solutions)}
    rows, column, scale, comprehensive_columns = solutions[0]
    return reconcile_rows(rows, parent_open, parent_close, tagged_income, scale, len(rows[0][1]) - column,
                          comprehensive_columns=comprehensive_columns, net_earnings_alias=net_earnings_alias)


def reconcile_rows(rows, parent_open, parent_close, tagged_income, scale, tail_offset, *,
                   period_balance=None, current_column=None, comprehensive_columns=False, net_earnings_alias=False):
    expected = len(rows[0][1])
    movements, balance = [], parent_open
    incomes, last_income, oci = [], None, None
    residuals, comprehensive_rounding = [], []
    tolerance = scale if scale > 1 else 0
    group = ""
    for label, values in rows[1:-1]:
        if not values:
            group = label.casefold()
            continue
        if OPENING_SUBTOTAL.fullmatch(label) or period_balance and period_balance.fullmatch(label):
            if len(values) != expected:
                return {"status": "opening-subtotal-does-not-close", "label": label}
            column = current_column if current_column is not None else -tail_offset
            difference = values[column] * scale - balance
            if abs(difference) > tolerance:
                return {"status": "opening-subtotal-does-not-close", "label": label, "differenceUsd": difference}
            if difference:
                residuals.append({"line": label, "amountUsd": difference})
                balance += difference
            continue
        if COMPREHENSIVE_SUBTOTAL.fullmatch(label):
            if comprehensive_columns and last_income is None and len(values) == expected:
                last_income, oci, total = (value * scale for value in values[-3:])
                if last_income + oci != total:
                    return {"status": "comprehensive-components-do-not-close", "label": label}
                incomes.append(last_income)
                movements.extend([
                    {"line": label, "category": "filedNetIncome", "amountUsd": last_income},
                    {"line": label, "category": "otherComprehensiveIncome", "amountUsd": oci},
                ])
                balance += total
                continue
            column = current_column if current_column is not None else -tail_offset
            if last_income is None or oci is None:
                return {"status": "comprehensive-subtotal-does-not-close", "label": label}
            difference = values[column] * scale - last_income - oci
            if abs(difference) > tolerance:
                return {"status": "comprehensive-subtotal-does-not-close", "label": label}
            if difference:
                comprehensive_rounding.append({"line": label, "amountUsd": difference})
            continue
        if current_column is not None:
            if len(values) != expected:
                return {"status": "unresolved-comparative-equity-row", "label": label, "values": values}
            amount = values[current_column] * scale
        elif len(values) < tail_offset or (tail_offset > 1 and len(values) != expected):
            return {"status": "unresolved-movement-column", "label": label, "values": values}
        else:
            amount = values[-tail_offset] * scale
        kind = "filedNetIncome" if net_earnings_alias and label.casefold() == "net earnings" else movement_type(label, group)
        if kind == "filedNetIncome":
            incomes.append(amount)
            last_income = amount
            oci = None
        elif kind == "otherComprehensiveIncome":
            oci = (oci or 0) + amount
        movements.append({"line": label, "category": kind, "amountUsd": amount})
        balance += amount
    difference = parent_close - balance
    income = sum(incomes)
    income_difference = income - tagged_income
    income_agrees = income_difference == 0 or len(incomes) > 1 and abs(income_difference) <= tolerance
    if not incomes or not income_agrees or oci is None or abs(difference) > tolerance:
        return {"status": "filed-equity-or-income-does-not-close", "closingDifferenceUsd": balance - parent_close,
                "statementNetIncomeUsd": income, "taggedNetIncomeUsd": tagged_income, "movements": movements}
    result = {"status": "reconciled", "openingParentEquityUsd": parent_open, "closingParentEquityUsd": parent_close,
              "statementUnits": scale, "parentEquityColumnFromRight": tail_offset, "movements": movements,
              "unallocatedPresentationResidualUsd": difference + sum(row["amountUsd"] for row in residuals)}
    if residuals:
        if difference:
            residuals.append({"line": rows[-1][0], "amountUsd": difference})
        result["presentationResidualsWithInterimSubtotals"] = residuals
    if comprehensive_rounding:
        result["presentationResidualsWithComprehensiveSubtotals"] = comprehensive_rounding
    if income_difference:
        result.update(taggedNetIncomeUsd=tagged_income, statementNetIncomeUsd=income,
                      presentationResidualFromSummingQuarterlyIncomeUsd=income_difference)
    return result


def precision_join(before, after, left_key="closingParentEquityUsd"):
    left, right = before[left_key], after["openingParentEquityUsd"]
    if left == right:
        return None
    left_unit, right_unit = before.get("statementUnits"), after.get("statementUnits")
    if left_unit == right_unit or not left_unit or not right_unit:
        return False
    difference = right - left
    if left % left_unit or right % right_unit or 2 * abs(difference) >= max(left_unit, right_unit):
        return False
    return {"beforePeriod": before["period"], "afterPeriod": after["period"],
            "beforeReportedUsd": left, "afterReportedUsd": right, "beforeUnits": left_unit, "afterUnits": right_unit,
            "amountUsd": difference}


def aggregate(annuals, formation, target):
    if any(row["status"] != "reconciled" for row in annuals):
        return None
    alignment = [precision_join(before, after) for before, after in zip(annuals, annuals[1:])]
    if any(seam is False for seam in alignment):
        return None
    alignments = [seam for seam in alignment if seam] + [seam for row in annuals for seam in row.get("filingPrecisionAlignment", ())]
    precision_difference = sum(seam["amountUsd"] for seam in alignments)
    totals = Counter()
    for row in annuals:
        for movement in row["movements"]:
            totals[movement["category"]] += movement["amountUsd"]
    open_parent, close_parent = annuals[0]["openingParentEquityUsd"], annuals[-1]["closingParentEquityUsd"]
    open_book, close_book = formation["commonBook"], target["commonBook"]
    open_tangible, close_tangible = formation["tangibleCommonEquity"], target["tangibleCommonEquity"]
    other_equity = (close_parent - close_book) - (open_parent - open_book)
    intangibles = (close_book - close_tangible) - (open_book - open_tangible)
    residual = sum(row["unallocatedPresentationResidualUsd"] for row in annuals)
    change = close_tangible - open_tangible
    if sum(totals.values()) + residual + precision_difference - other_equity - intangibles != change:
        raise ValueError("The tangible common equity endpoint bridge did not close")
    return {"openingTangibleCommonEquityUsd": open_tangible, "closingTangibleCommonEquityUsd": close_tangible,
            "changeInTangibleCommonEquityUsd": change, "filedParentEquityMovementsUsd": dict(sorted(totals.items())),
            "changeInParentEquityOutsideCommonUsd": other_equity, "changeInDeductedIntangiblesUsd": intangibles,
            "unallocatedPresentationResidualUsd": residual,
            **({"filingPrecisionAlignmentUsd": precision_difference, "filingPrecisionAlignment": alignments} if alignments else {})}


def single_fact(company, tag, access, period, start=None):
    values = SOURCE.fact_values(company, tag, "USD", access, start, period)
    if len(values) != 1:
        raise ValueError(f"Expected one tagged {tag} in {access} for {start}–{period}")
    return int(min(values))


def annual_income(company, access, year):
    start, end = f"{year}-01-01", f"{year}-12-31"
    primary = "NetIncomeLoss"
    tag = primary if SOURCE.fact_values(company, primary, "USD", access, start, end) else (
        "NetIncomeLossAvailableToCommonStockholdersBasic")
    return tag, single_fact(company, tag, access, end, start)


def run(args):
    tangible, tangible_digest = SOURCE.receipt(TANGIBLE)
    formation, formation_digest = SOURCE.receipt(FUNDAMENTALS)
    amortization, amortization_digest = SOURCE.receipt(AMORTIZATION)
    if tangible["dependencySha256"][FUNDAMENTALS] != formation_digest:
        raise ValueError("Frozen tangible equity uses a different filing archive")
    deps = {TANGIBLE: tangible_digest, FUNDAMENTALS: formation_digest, AMORTIZATION: amortization_digest}
    replay = json.loads(args.source_receipt.read_text()) if args.source_receipt else None
    if replay and deps != replay["dependencySha256"]:
        raise ValueError("The original rollforward dependencies changed")
    known = {}
    for receipt in (tangible, amortization):
        known.update(json.loads(SOURCE.archived(receipt["documents"])))
    replay_sources = json.loads(SOURCE.archived(replay["sources"])) if replay else {}
    sources, details, counts = {}, [], Counter()
    for cohort in json.loads(SOURCE.archived(tangible["detail"])):
        for pair in cohort["cases"]:
            first, last = pair["formation"], pair["target"]
            if (not pair["bothBankLinksAndEarnings"] or first["status"] != "reconciled" or last["status"] != "reconciled"
                    or any(date["filing"]["form"] != "10-K" or not date["filing"]["periodEnd"].endswith("-12-31")
                           for date in (first, last))):
                continue
            counts["eligibleAnnualPairs"] += 1
            first_year, last_year = (int(date["filing"]["periodEnd"][:4]) for date in (first, last))
            if last_year - first_year != 5:
                raise ValueError("Expected five annual statement intervals")
            cik = pair["cik"]
            archive = formation["sources"][cik]
            catalog = ACQUISITIONS.catalog(archive)
            facts = json.loads(SOURCE.archived(archive["facts.json.gz"]))
            if int(facts["cik"]) != int(cik):
                raise ValueError(f"Company Facts issuer mismatch: {cik}")
            company = facts["facts"]["us-gaap"]
            annuals = []
            for year in range(first_year + 1, last_year + 1):
                period, previous = f"{year}-12-31", f"{year - 1}-12-31"
                original = sorted((filed, access, name) for access, (form, end, filed, name) in catalog.items()
                                  if form == "10-K" and end == period)
                if not original:
                    annuals.append({"status": "original-annual-filing-unavailable", "period": period})
                    continue
                filed, access, name = original[0]
                if year == last_year and last["filing"]["accession"] != access:
                    raise ValueError(f"Last annual filing differs from the frozen outcome: {access}")
                url = f"https://www.sec.gov/Archives/edgar/data/{int(cik)}/{access.replace('-', '')}/{name}"
                pin = replay_sources.get(access) if replay else known.get(access)
                if pin:
                    raw = SOURCE.archived(pin["compressedSha256"])
                elif replay:
                    raise ValueError(f"Missing archived annual source: {access}")
                else:
                    raw, checksum = SOURCE.stage_html(args.directory / (access + ".html.gz"))
                    pin = {"source": url, "originalSha256": SOURCE.digest(raw), "compressedSha256": checksum}
                if pin["source"] != url or pin["originalSha256"] != SOURCE.digest(raw):
                    raise ValueError(f"Original annual source changed: {access}")
                sources[access] = {key: pin[key] for key in ("source", "originalSha256", "compressedSha256")}
                try:
                    parent_open = single_fact(company, "StockholdersEquity", access, previous)
                    parent_close = single_fact(company, "StockholdersEquity", access, period)
                    income_basis, income = annual_income(company, access, year)
                except ValueError as error:
                    result = {"status": "original-tagged-anchors-unresolved", "reason": str(error)}
                else:
                    result = {"taggedIncomeBasis": income_basis,
                              **annual_statement(SOURCE.NOTES.visible_blocks(raw), year, parent_open, parent_close, income)}
                counts["annualStatementsRead"] += 1
                counts["annualStatementsReconciled"] += result["status"] == "reconciled"
                counts["annualStatementsWithPresentationResidual"] += bool(result.get("unallocatedPresentationResidualUsd"))
                annuals.append({"period": period, "filed": filed, "accession": access, **result})
            bridge = aggregate(annuals, first, last)
            counts["fiveYearBridgesReconciled"] += bridge is not None
            counts["fiveYearBridgesWithoutPresentationResidual"] += bridge is not None and all(
                row["unallocatedPresentationResidualUsd"] == 0 for row in annuals)
            details.append({"cik": cik, "ticker": pair["ticker"], "decisionAt": cohort["decisionAt"],
                            "annualStatements": annuals, "tangibleCommonEquityBridge": bridge})
    return {
        "schemaVersion": 1, "mode": "annual-bank-equity-rollforward", "dependencySha256": deps,
        "policy": "Close parent equity year by year from the first filed statements. Match the opening and closing "
                  "parent equity and the period net income to exact accession facts. Record any unexplained residual "
                  "of at most one displayed unit separately. Convert parent book change to tangible common book "
                  "with the frozen endpoints. The bridge measures recorded equity movements.",
        "counts": dict(counts), "sources": SOURCE.store(sources), "detail": SOURCE.store(details),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, default=Path(".valuation-backtest/bank-roster/scope"))
    parser.add_argument("--source-receipt", type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    report = run(args)
    args.output.write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report["counts"], sort_keys=True))
