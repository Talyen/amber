"""Measure consolidated capital sensitivity using original balance-sheet loan exposures."""

import argparse
from collections import Counter, defaultdict
from datetime import date
from decimal import Decimal, ROUND_CEILING, ROUND_FLOOR
import importlib.util
import json
from pathlib import Path
import re


SPEC = importlib.util.spec_from_file_location("bank_parent_capital", Path(__file__).with_name(
    "valuation-research-bank-parent-capital.py"))
PARENT = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PARENT)
SOURCE = PARENT.SOURCE
TABLES = SOURCE.TABLES
FUNDS = "bank-fundamentals-freeze"
CREDIT = "bank-credit-capital-receipt"
CAPITAL = "bank-parent-capital-receipt"
RECOVERED_CAPITAL = "bank-recovered-parent-capital-receipt"
GROSS = (r"(?:gross loans|(?:total )?loans(?: and leases)?|loans (?:receivable|held for investment|HFI)|"
         r"loans \(including covered loans of \$[\d,]+[^)]*\)|"
         r"(?:loans|total loans|portfolio loans|loans held for investment), net of unearned income|loans, net of unearned discounts)")
NET = (r"(?:net loans(?: and leases| held for investment| HFI)?|"
       r"(?:portfolio )?loans(?: receivable)?, net(?: of allowance(?: for loan losses)?)?)")
HELD_FOR_SALE = re.compile(r"(?:(?:residential(?: mortgage)?|mortgage|commercial|consumer) )?loans held[- ]for[- ]sale\b.*", re.I)
ALLOWANCE = (r"(?:less:? )?(?:allowance|reserve) for (?:loan(?: and lease)? losses|credit losses(?: on loans(?: HFI)?)?)"
             r"(?: ?\([a-z0-9]+\))?")
COVERED_AMOUNT = re.compile(r"loans \(including covered loans of \$([\d,]+) and \$[\d,]+\)", re.I)
COMBINED_NET = re.compile(r"Loans receivable, net of allowance for credit losses of \$([\d,]+) "
                          r"(?:and \$[\d,]+ )?as of ([^,]+, \d{4}) and ", re.I)
ASSETS = re.compile(r"total assets", re.I)
BALANCE = re.compile(r"total liabilities and (?:(?:shareholders|stockholders)[’'] )?equity", re.I)
MONTHS = {**TABLES.MONTHS, **{month[:3]: index for month, index in TABLES.MONTHS.items()}}
BALANCE_DATE = re.compile(r"\b(" + "|".join(MONTHS) + r")\.?\s+(\d{1,2})(?:\s*,?\s*((?:19|20)\d{2}))?\b", re.I)
TAG_FIELDS = {
    "loansBeforeAllowanceUsdThousands": ("LoansAndLeasesReceivableNetOfDeferredIncome",
                                         "LoansAndLeasesReceivableGrossCarryingAmount"),
    "netLoansUsdThousands": ("LoansAndLeasesReceivableNetReportedAmount",),
    "allowanceUsdThousands": ("LoansAndLeasesReceivableAllowance", "FinancingReceivableAllowanceForCreditLosses"),
}


def column_date(rows, column, period, annual=False, filing_scope=False):
    instant = date.fromisoformat(period)
    headers = [text for row in rows for left, right, text in row if left <= column < right]
    years = {int(match[1]) for text in headers if (match := re.fullmatch(r"((?:19|20)\d{2})(?: \((?:un)?audited\))?", text, re.I))}
    dates = [m for text in headers for m in BALANCE_DATE.finditer(text)]
    if filing_scope:
        if any(re.fullmatch(r"\d{1,2}/\d{1,2}/\d{4}", value)
               and tuple(map(int, value.split("/"))) == (instant.month, instant.day, instant.year)
               for value in headers):
            return True
        dates = [m for text in headers for m in BALANCE_DATE.finditer(re.sub(r"\bSept\.", "Sep.", text))]
    if not dates:
        return annual and period.endswith("-12-31") and years == {instant.year}
    return any((MONTHS[m[1].lower()], int(m[2])) == (instant.month, instant.day)
               and (int(m[3]) == instant.year if m[3] else years == {instant.year})
               for m in dates)


def amount_at(row, column):
    for index, (left, right, _) in enumerate(row[1:]):
        if left <= column < right:
            parsed = TABLES.number(row[1:], index)
            return parsed[0] if parsed else None
    return None


def subtotal(positions, period, tolerance=0):
    def find(pattern):
        label = re.compile(pattern, re.I)
        return [item for item in positions if label.fullmatch(item["label"])]

    allowance_rows = find(ALLOWANCE)
    loan_rows = find(GROSS)
    net_rows = find(NET)
    covered = None
    separate_net_rows = []
    if split := find(r"total loans - excluding covered loans"):
        loan_rows = [*split, *find(r"covered loans")]
        if len(loan_rows) != 2:
            return None
        allowance_rows = []
        covered = loan_rows[1]["amount"]
        for loan, allowance_class, net_label in zip(loan_rows, ("uncovered", "covered"),
                                                    ("net loans - excluding covered loans", "net loans - covered")):
            allowance_class_rows = find(ALLOWANCE + " - " + allowance_class)
            net_class_rows = find(net_label)
            if (len(allowance_class_rows) != 1 or len(net_class_rows) != 1 or
                    loan["amount"] - abs(allowance_class_rows[0]["amount"]) != net_class_rows[0]["amount"]):
                return None
            allowance_rows.extend(allowance_class_rows)
            separate_net_rows.extend(net_class_rows)
    elif loan_rows and (disclosure := COVERED_AMOUNT.fullmatch(loan_rows[0]["label"])):
        # This two-value wording places the current period before the comparison period.
        covered = Decimal(disclosure[1].replace(",", ""))

    if len(loan_rows) in (1, 2) and len(allowance_rows) == len(loan_rows) and len(net_rows) == 1:
        gross = sum(row["amount"] for row in loan_rows)
        allowance = sum(abs(row["amount"]) for row in allowance_rows)
        net = net_rows[0]["amount"]
        evidence = [*loan_rows, *allowance_rows, *separate_net_rows, *net_rows]
        method = "printed-portfolio-loans-before-allowance"
    else:
        embedded = [(row, match) for row in positions if (match := COMBINED_NET.match(row["label"]))
                    and match[2] == PARENT.disclosed_date(period)]
        if len(embedded) != 1 or loan_rows:
            return None
        row, match = embedded[0]
        net = row["amount"]
        allowance = Decimal(match[1].replace(",", ""))
        gross = net + allowance
        evidence = [row]
        method = "printed-net-loans-plus-allowance-in-row-label"
    if gross <= 0 or net <= 0 or abs(net - (gross - allowance)) > tolerance or covered is not None and not 0 < covered <= gross:
        return None
    return gross, allowance, net, covered, method, evidence


def as_number(amount):
    return int(amount) if amount == amount.to_integral_value() else float(amount)


def original_loans(tables, assets_usd, period, *, annual=False, recovered=False, filing_scope_subtotal=None):
    candidates = []
    for table_number, table in enumerate(tables, 1):
        asset_rows = [(i, row) for i, row in enumerate(table) if row and ASSETS.fullmatch(row[0][2])]
        balance_rows = [row for row in table if row and BALANCE.fullmatch(row[0][2])]
        if filing_scope_subtotal and not asset_rows and not balance_rows:
            totals = [(i, row) for i, row in enumerate(table) if row and row[0][2].lower() == "total"]
            if (len(totals) == 2 and any(row and row[0][2].lower() == "assets" for row in table[:totals[0][0]])
                    and any(row and row[0][2].lower().startswith("liabilities") for row in
                            table[totals[0][0] + 1:totals[1][0]])):
                asset_rows, balance_rows = totals[:1], [totals[1][1]]
        if len(asset_rows) != 1 or len(balance_rows) != 1:
            continue
        asset_at, asset_row = asset_rows[0]
        headers = table[:min(asset_at, 10)]
        for i, (column, _, _) in enumerate(asset_row[1:]):
            parsed = TABLES.number(asset_row[1:], i)
            if not parsed or parsed[0] <= 0:
                continue
            balance_total = amount_at(balance_rows[0], column)
            if balance_total is None and filing_scope_subtotal:
                dated_totals = [amount for left, _, _ in balance_rows[0][1:]
                                if column_date(headers, left, period, annual, filing_scope=True)
                                and (amount := amount_at(balance_rows[0], left)) is not None]
                if len(dated_totals) == 1:
                    balance_total = dated_totals[0]
            if balance_total != parsed[0]:
                continue
            scale = 1 if recovered and parsed[0] == assets_usd else 1_000
            if parsed[0] * scale != assets_usd:
                continue
            if not column_date(headers, column, period, annual, filing_scope=bool(filing_scope_subtotal)):
                continue
            rows = [{"row": j, "label": line[0][2], "amount": amount} for j, line in enumerate(table[:asset_at], 1)
                    if line and (amount := amount_at(line, column)) is not None]
            tolerance = int(recovered and scale > 1)
            result = subtotal(rows, period, tolerance=tolerance)
            if result is None and filing_scope_subtotal:
                result = filing_scope_subtotal(rows, period, tolerance)
            if result:
                gross, allowance, net, covered, method, evidence = result
                held_for_sale = [row for row in rows if HELD_FOR_SALE.fullmatch(row["label"]) or (
                    filing_scope_subtotal and re.match(r"(?:other |non-covered |mortgage )?loans held[- ]for[- ]sale\b",
                                                       row["label"], re.I))]
                if any(value != value.to_integral_value() for value in (gross, allowance, net, covered or Decimal(0),
                                                                       *(row["amount"] for row in held_for_sale))):
                    raise ValueError("Expected thousands of dollars in the original balance sheet")
                def thousands(amount):
                    return as_number(amount * scale / 1_000)

                residual = net - (gross - allowance)
                candidates.append({"loansBeforeAllowanceUsdThousands": thousands(gross), "allowanceUsdThousands": thousands(allowance),
                                   "netLoansUsdThousands": thousands(net), "reportedCoveredLoansUsdThousands": (
                                       thousands(covered) if covered is not None else None), "method": method,
                                   "separatelyReportedLoansHeldForSaleUsdThousands": (
                                       thousands(sum(row["amount"] for row in held_for_sale)) if held_for_sale else None),
                                   "balanceSheetTable": table_number, "balanceSheetColumn": column + 1,
                                   "totalAssetsUsdThousands": thousands(parsed[0]), "totalAssetsRow": asset_at + 1,
                                   **({"statementUnits": scale} if scale != 1_000 else {}),
                                   **({"loanBalancePresentationResidualUsdThousands": thousands(residual)} if residual else {}),
                                   "displayedLoanRows": [{**row, "amount": int(row["amount"])} for row in
                                                         sorted([*evidence, *held_for_sale], key=lambda row: row["row"])]})
    monetary_fields = (*TAG_FIELDS, "reportedCoveredLoansUsdThousands", "separatelyReportedLoansHeldForSaleUsdThousands")
    if len({tuple(candidate[field] for field in monetary_fields) for candidate in candidates}) != 1:
        return None
    return candidates[0]


def sensitivities(original, regime, loans):
    if regime == PARENT.LEGACY:
        return {"status": "predecessor-tier-one-kept-separate"}
    numerator, denominator = original["capitalUsdThousands"], original["riskWeightedAssetsUsdThousands"]
    intervals = original["riskWeightedAssetsIntervalUsdThousands"]
    if numerator is None or denominator is None and intervals is None:
        return {"status": "consolidated-capital-or-denominator-unavailable-in-original"}
    if regime != PARENT.CET1 or numerator <= 0 or loans <= 0 or denominator is not None and denominator <= 0:
        raise ValueError("Unsupported consolidated CET1 sensitivity inputs")
    if denominator is not None:
        return {"status": "filed-denominator", "scenarios": [
            PARENT.CREDIT.scenario(numerator, denominator, loans, shock) for shock in PARENT.CREDIT.SHOCK_BPS]}
    left, right = map(Decimal, intervals)
    if not 0 < left <= right:
        raise ValueError("Invalid consolidated denominator interval")
    scenarios = []
    for shock in PARENT.CREDIT.SHOCK_BPS:
        loss = Decimal(str(loans)) * shock / 10_000
        remaining = numerator - loss
        # Both bounds are evaluated because losses can push CET1 below zero.
        ratios = [PARENT.decimal_ratio(remaining, rwa) for rwa in (left, right)]
        scenarios.append({"lossBasisPointsOfGrossLoans": shock, "lossUsdThousands": format(loss.normalize(), "f"),
                          "remainingCet1RatioPctInterval": [
                              str(min(ratios).quantize(Decimal("0.0001"), rounding=ROUND_FLOOR)),
                              str(max(ratios).quantize(Decimal("0.0001"), rounding=ROUND_CEILING))]})
    return {"status": "bounded-filed-denominator", "scenarios": scenarios}


def replay(recovered=False):
    hashes = {}

    def receipt(name):
        data, hashes[name] = SOURCE.receipt(name)
        return data

    capital_name = RECOVERED_CAPITAL if recovered else CAPITAL
    credit_name = PARENT.RECOVERED_CREDIT if recovered else CREDIT
    parent, credit, frozen = (receipt(name) for name in (capital_name, credit_name, FUNDS))
    if parent["dependencySha256"][credit_name] != hashes[credit_name] or credit["dependencySha256"][FUNDS] != hashes[FUNDS]:
        raise ValueError("The parent capital and charter credit receipts no longer match the frozen inputs")
    charter_windows = {(row["decisionAt"], row["cik"]): row for row in json.loads(SOURCE.archived(credit["detail"]))}
    positions = json.loads(SOURCE.archived(parent["detail"]))
    facts_by_issuer = {}
    output, by_window, counts = [], defaultdict(dict), Counter()
    for entry in positions:
        cik, sleeve, period = (entry[key] for key in ("cik", "sleeve", "period"))
        window_key = entry["decisionAt"], cik
        window = charter_windows[window_key]
        original = entry["originalSec"]
        filing = original["filing"]
        if (window["holdingCompanyRssd"] != entry["rssd"] or window["ticker"] != entry["ticker"] or filing["periodEnd"] != period or
                window["consolidatedCreditProvision"][sleeve]["periodComponents"]["current"]["filing"] != filing or
                sleeve == "formation" and not PARENT.before_decision(filing, entry["decisionAt"]) or
                sleeve in by_window[window_key]):
            raise ValueError(f"Loan and parent regulatory evidence do not align: {cik} {period}")

        facts_ref = frozen["sources"][cik]["facts.json.gz"]
        if cik not in facts_by_issuer:
            facts = json.loads(SOURCE.archived(facts_ref))
            if int(facts["cik"]) != int(cik):
                raise ValueError("SEC Company Facts issuer differs from frozen filing")
            facts_by_issuer[cik] = facts["facts"]["us-gaap"]

        def values(tag):
            return SOURCE.fact_values(facts_by_issuer[cik], tag, "USD", filing["accession"], None, period)

        assets = values("Assets")
        raw = SOURCE.archived(original["compressedSha256"])
        if len(assets) != 1 or SOURCE.digest(raw) != original["originalSha256"]:
            raise ValueError(f"Could not establish original assets and source for {cik} {period}")
        loans = original_loans(TABLES.FilingTables(raw).tables, next(iter(assets)), period,
                               annual=recovered and filing["form"] == "10-K", recovered=recovered)
        if loans is None:
            raise ValueError(f"Could not close the original consolidated loan and allowance balances for {cik} {period}")
        tags = {field: {tag: [int(amount) for amount in sorted(amounts)] for tag in field_tags if (amounts := values(tag))}
                for field, field_tags in TAG_FIELDS.items()}
        loans["corroboratingCompanyFactTags"] = {field: [
            tag for tag, amounts in tagged.items() if amounts == [Decimal(str(loans[field])) * 1_000]]
            for field, tagged in tags.items()}
        loans["taggedCandidatesUsd"] = tags

        bank_quarter = window["bankCharters"][0 if sleeve == "formation" else -1]
        if bank_quarter["period"] != period:
            raise ValueError(f"Charter and consolidated credit endpoints differ for {cik} {period}")
        portfolio = loans["loansBeforeAllowanceUsdThousands"]
        charter_portfolio = sum(row["grossLoansUsdThousands"] for row in bank_quarter["bankCharters"])
        sale_loans = loans["separatelyReportedLoansHeldForSaleUsdThousands"]
        charter_difference = as_number(Decimal(str(portfolio)) - charter_portfolio)
        sale_inclusive_difference = as_number(Decimal(str(charter_difference)) + Decimal(str(sale_loans))) if sale_loans is not None else None
        stress = sensitivities(original, entry["regime"], portfolio)
        counts["loanBalancesVerified"] += 1
        counts["loanAmountsDifferFromCharterTotal"] += charter_difference != 0
        counts["heldForSaleExactlyClosesCharterDifference"] += charter_difference != 0 and sale_inclusive_difference == 0
        counts[stress["status"]] += 1
        by_window[window_key][sleeve] = stress
        output.append({"decisionAt": entry["decisionAt"], "cik": cik, "ticker": entry["ticker"], "rssd": entry["rssd"],
                       "period": period, "sleeve": sleeve, "regime": entry["regime"], "filing": filing,
                       "originalSha256": original["originalSha256"], "compressedSha256": original["compressedSha256"],
                       "reportedCapitalUsdThousands": original["capitalUsdThousands"],
                       "reportedRiskWeightedAssetsUsdThousands": original["riskWeightedAssetsUsdThousands"],
                       "riskWeightedAssetsIntervalUsdThousands": original["riskWeightedAssetsIntervalUsdThousands"],
                       "loans": loans, "insuredCharterSumGrossLoansUsdThousands": charter_portfolio,
                       "parentMinusCharterGrossLoansUsdThousands": charter_difference,
                       "parentIncludingReportedHeldForSaleMinusCharterGrossLoansUsdThousands": sale_inclusive_difference,
                       "sensitivity": stress})
    if set(by_window) != set(charter_windows) or any(set(sleeves) != {"formation", "target"} for sleeves in by_window.values()):
        raise ValueError("The loan replay does not cover the paired regulatory capital input histories")
    counts["historiesWithScenariosAtBothEndpoints"] = sum(
        all("scenarios" in sleeve for sleeve in slices.values()) for slices in by_window.values())
    return {"schemaVersion": 1, "mode": "recovered-bank-consolidated-holding-company-credit-loss-sensitivity" if recovered
            else "bank-consolidated-holding-company-credit-loss-sensitivity", "dependencySha256": hashes,
            "policy": "Use the original consolidated portfolio balance before allowance, including any explicitly covered loans. "
                      "Loans held for sale are outside the portfolio. Reduce CET1 dollar for dollar for incremental losses "
                      "at 100 and 300 basis points. Hold risk-weighted assets fixed and give no credit for earnings, taxes, "
                      "existing reserves or loss-sharing receipts. Use only the original filing for the sensitivity denominator. "
                      "Preserve predecessor Tier 1 and charter comparisons separately.", "counts": dict(counts),
            "detail": SOURCE.store(output)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--recovered", action="store_true")
    args = parser.parse_args()
    if args.output is None:
        args.output = Path("research/valuation") / (
            "bank-recovered-parent-stress-receipt.json" if args.recovered else "bank-parent-stress-receipt.json")
    result = replay(recovered=args.recovered)
    args.output.write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps(result["counts"], indent=2))
