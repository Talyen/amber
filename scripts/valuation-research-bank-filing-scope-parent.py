"""Reconcile expanded bank histories against filed consolidated capital and loan balances."""

import argparse
from collections import Counter, defaultdict
from decimal import Decimal
import importlib.util
import json
from pathlib import Path
import re


def import_stress():
    spec = importlib.util.spec_from_file_location("bank_parent_stress", Path(__file__).with_name(
        "valuation-research-bank-parent-stress.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


STRESS = import_stress()
PARENT = STRESS.PARENT
SOURCE = PARENT.SOURCE
TABLES = PARENT.load("parent-tables")
CREDIT = "bank-filing-scope-credit-capital-receipt"
FUNDAMENTALS = "bank-fundamentals-freeze"
SOURCES = {
    "bank-amortization-receipt": "documents",
    "bank-tangible-receipt": "documents",
    "bank-filing-scope-recovery-receipt": "documents",
    PARENT.CREDIT.FILING_SCOPE_EQUITY: "sources",
}
SUPPLEMENT = "bank-tangible-supplement-receipt"
REGULATORY = "bank-regulatory-receipt"
GROSS_LOANS = re.compile(
    r"(?:(?:total )?loans(?: and (?:leases|lease finance receivables|leases receivable))?"
    r"|loans(?: receivable| held for investment)|held for investment|loans held for investment before allowance)"
    r"(?:, net of (?:deferred fees and costs|unearned income(?: and deferred costs and fees)?))?"
    r"(?:,? excluding covered loans)?", re.I)
NET_LOANS = re.compile(
    r"(?:net loans(?: and (?:leases|lease finance receivables)| held for investment)?"
    r"|(?:total )?loans(?: receivable| held for investment| and leases receivable)?, net"
    r"(?: of allowance(?: for (?:credit|loan) losses(?: on loans(?: and leases)?| \(loans\))?)?)?)", re.I)
ALLOWANCE = re.compile(r"(?:less:?\s*)?allowance for (?:covered loan losses|loan and covered loan losses|loan losses"
                       r"|loan and lease losses (?:uncovered|covered)"
                       r"|credit losses(?: on loans(?: and leases)?| \(loans\))?)", re.I)
EMBEDDED_ALLOWANCE = re.compile(
    r"(?P<portfolio>loans(?: receivable| held for investment)?(?:, excluding covered loans)?|covered loans|non covered loans)"
    r"(?:, net of| \(net of) allowance for (?:credit|loan(?: and lease)?) losses(?: \([“\"]ALLL[”\"]\))?"
    r" of \$(?P<allowance>[\d,]+)(?P<comparison>[^$;]*\$[\d,]+[^$;]*)?"
    r"(?:; includes assets pledged as collateral of [^)]+)?\)?", re.I)
OTHER_PORTFOLIO_LOANS = re.compile(
    r"loans receivable, (?:(?:mortgage finance|mortgage warehouse|installment), at fair value|PPP)", re.I)


def filing_scope_subtotal(rows, period, tolerance, covered_note=None):
    """Reconciling loan disclosures from the additional issuers' balance-sheet presentations."""
    def label(row):
        text = re.sub(r"\bless\s*-\s*", "Less: ", row["label"].replace("—", "-").replace("–", "-"), flags=re.I)
        return " ".join(text.replace("-", " ").split())

    def select(pattern):
        return [row for row in rows if pattern.fullmatch(label(row))]

    embedded = [(row, found) for row in rows if (found := EMBEDDED_ALLOWANCE.fullmatch(label(row)))]
    net_rows = select(NET_LOANS)
    if embedded:
        for _, found in embedded:
            allowance_text = found[0].split(";", 1)[0]
            dates = TABLES.days_in(allowance_text)
            current_amount_caption = allowance_text.split("$", 2)[1]
            if dates and PARENT.disclosed_date(period) not in current_amount_caption:
                return None
            if year := re.search(r"\bin ((?:19|20)\d{2})\b", current_amount_caption):
                if year[1] != period[:4]:
                    return None
            if not dates and re.search(r"\bat [A-Za-z]", current_amount_caption):
                return None
        net = sum(row["amount"] for row, _ in embedded)
        allowance = sum(Decimal(found["allowance"].replace(",", "")) for _, found in embedded)
        covered = [row["amount"] + Decimal(found["allowance"].replace(",", "")) for row, found in embedded
                   if found["portfolio"].lower() == "covered loans"]
        split = len(embedded) == 2 and sum(
            "excluding covered loans" in found["portfolio"].lower() or found["portfolio"].lower() == "non covered loans"
            for _, found in embedded) == len(covered) == 1
        if (len(embedded) != 1 and not split) or (split and (
                len(net_rows) != 1 or abs(net_rows[0]["amount"] - net) > tolerance)):
            return None
        if not split and "covered loans" in embedded[0][1]["portfolio"].lower():
            return None
        if net > 0 and allowance >= 0:
            return (net + allowance, allowance, net, covered[0] if covered else None,
                    "dated-net-loans-and-embedded-allowance", [*(row for row, _ in embedded), *net_rows])
        return None

    gross_rows = select(GROSS_LOANS)
    covered_rows = select(re.compile(r"covered loans", re.I))
    if not gross_rows or len(covered_rows) > 1:
        return None
    covered_net = [row for row in rows if re.match(r"covered loans .*net\b", label(row), re.I)]
    if covered_rows:
        uncovered = [row for row in gross_rows if "excluding covered loans" in label(row).lower()]
        total = [row for row in gross_rows if label(row).lower() == "total loans"]
        if len(uncovered) != 1 or len(gross_rows) != len(uncovered) + len(total):
            return None
        gross_rows = [*uncovered, *covered_rows]
        if total and abs(sum(row["amount"] for row in gross_rows) - total[0]["amount"]) > tolerance:
            return None
    elif len(gross_rows) == 1:
        gross_rows.extend(select(OTHER_PORTFOLIO_LOANS))
    else:
        return None
    allowance_rows = select(ALLOWANCE)
    if not allowance_rows or len(allowance_rows) > 2 or (len(allowance_rows) == 2 and not covered_rows):
        return None
    if len(allowance_rows) == 2:
        separated = [["less: allowance for loan and lease losses " + scope,
                      "less: allowance for " + alternative + "loan losses"]
                     for scope, alternative in (("uncovered", ""), ("covered", "covered "))]
        if any(label(row).lower() not in allowed for row, allowed in zip(allowance_rows, separated)):
            return None
    gross, allowance = sum(row["amount"] for row in gross_rows), sum(abs(row["amount"]) for row in allowance_rows)
    if len(net_rows) > 1:
        net_rows = [row for row in net_rows if label(row).lower() == "net loans held for investment"]
    if len(net_rows) != 1 or min(gross, net_rows[0]["amount"]) <= 0:
        return None
    net = net_rows[0]["amount"]
    if abs(gross - allowance - net) > tolerance:
        return None
    if covered_net:
        if (not covered_note or covered_rows or len(covered_net) != 1 or len(gross_rows) != 1
                or "excluding covered loans" not in label(gross_rows[0]).lower()
                or covered_net[0]["amount"] != covered_note["net"]):
            return None
        return (gross + covered_note["gross"], allowance + covered_note["allowance"], net + covered_note["net"],
                Decimal(covered_note["gross"]), "balance-sheet-loans-with-dated-covered-loan-note",
                [*gross_rows, *allowance_rows, *net_rows, *covered_net])
    return (gross, allowance, net, covered_rows[0]["amount"] if covered_rows else None,
            "dated-portfolio-loans-and-allowance-subtotal", [*gross_rows, *allowance_rows, *net_rows])


def contextual_capital(text, ticker, period):
    caption = re.escape(PARENT.disclosed_date(period))
    patterns = {
        "BOKF": (rf"The common equity Tier 1 capital ratio at {caption},? was (?P<ratio>\d+\.\d+)%\. "
                 r"Other regulatory capital ratios include the Tier 1 capital ratio at \d+\.\d+%"),
        "TMP": (rf"Total capital as a percent of risk weighted assets .{{0,75}} at {caption}.{{0,550}}?"
                rf"Common equity Tier 1 capital was (?P<ratio>\d+\.\d+)% at {caption}.{{0,160}}?"
                rf"As of {caption}, the capital ratios for the Company[’']s subsidiary bank also"),
        "WTFC": (r"The following tables reflect various consolidated measures of capital as of the dates presented "
                 rf"and the capital guidelines established by the FRB for a bank holding company: {caption} "
                 r".{0,380}? Common equity Tier 1 capital to risk-weighted assets (?P<ratio>\d+\.\d+)"),
        "SFNC": (rf"The Company[’']s risk-based capital ratios at {caption} and .{{0,60}}? are presented in Table "
                 r"\d+ below: Table \d+: Risk-Based Capital .{0,180}? \(Dollars in thousands\) "
                 r".{0,1100}? Risk weighted assets \$ (?P<rwa>[\d,]+) .{0,205}? Ratios at end of period: "
                 r"Common equity Tier 1 ratio \(CET1\) (?P<ratio>\d+\.\d+) %"),
    }
    pattern = patterns.get(ticker)
    matches = list(re.finditer(pattern, text, re.I)) if pattern else []
    values = {(match["ratio"], match.groupdict().get("rwa")) for match in matches}
    if len(values) != 1:
        return None
    ratio, rwa = values.pop()
    return {"status": "dated-parent-narrative", "capitalUsdThousands": None, "ratioPct": ratio,
            "riskWeightedAssetsUsdThousands": PARENT.dollars(rwa) if rwa else None,
            "riskWeightedAssetsIntervalUsdThousands": None, "evidence": [match[0] for match in matches]}


def filing_capital(tables, raw, ticker, entity, period):
    tabular = TABLES.parent_capital(tables, ticker, entity, period, PARENT)
    text = re.sub(r"\s+", " ", " ".join(SOURCE.NOTES.visible_blocks(raw)).replace("\u200b", ""))
    try:
        registered = PARENT.filing_capital(ticker, period, text)
    except (KeyError, ValueError):
        registered = None
    if registered and tabular:
        filed, cross_check = Decimal(registered["ratioPct"]), Decimal(tabular["ratioPct"])
        finer, coarser = sorted((filed, cross_check), key=PARENT.precision)
        if not PARENT.rounding_agrees(finer, coarser) or (
                tabular["capitalUsdThousands"] is not None
                and tabular["capitalUsdThousands"] != registered["capitalUsdThousands"]):
            return {**tabular, "status": "dated-parent-table", "registeredReaderConflict": {
                "ratioPct": registered["ratioPct"], "capitalUsdThousands": registered["capitalUsdThousands"]}}
    if registered:
        return {**registered, "status": "registered-parent-disclosure"}
    if tabular:
        return {**tabular, "status": "dated-parent-table"}
    if contextual := contextual_capital(text, ticker, period):
        return contextual
    return {"status": "dated-parent-disclosure-unavailable", "capitalUsdThousands": None, "ratioPct": None,
            "riskWeightedAssetsUsdThousands": None, "riskWeightedAssetsIntervalUsdThousands": None}


def covered_loan_note(tables, period):
    labels = {"gross": "gross covered loans, net of discount", "allowance": "less: allowance for covered loan losses",
              "net": "net covered loans"}
    candidates = []
    for number, table in enumerate(tables, 1):
        by_label = {row[0][2].lower(): (index, row) for index, row in enumerate(table, 1) if row and row[0][0] == 0}
        if not set(labels.values()) <= by_label.keys():
            continue
        headers = table[:5]
        if not any(TABLES.THOUSANDS.search(value) for row in headers for _, _, value in row):
            continue
        gross = by_label[labels["gross"]][1]
        for column, _, _ in gross[1:]:
            if not STRESS.column_date(headers, column, period):
                continue
            amounts = {field: STRESS.amount_at(by_label[label][1], column) for field, label in labels.items()}
            if any(value is None or value < 0 or value != int(value) for value in amounts.values()):
                continue
            if amounts["gross"] > 0 and amounts["gross"] - amounts["allowance"] == amounts["net"]:
                candidates.append({**{field: int(value) for field, value in amounts.items()},
                                   "units": "USD thousands", "table": number, "column": column + 1,
                                   "rows": {field: by_label[label][0] for field, label in labels.items()}})
    if len(candidates) == 1:
        return candidates[0]
    return None


def loan_exposure(tables, facts, filing):
    def values(tag):
        return SOURCE.fact_values(facts, tag, "USD", filing["accession"], None, filing["periodEnd"])

    assets = values("Assets")
    if len(assets) != 1:
        return {"status": "original-company-assets-unavailable"}
    period = filing["periodEnd"]
    note = covered_loan_note(tables, period) if filing["source"].startswith(
        "https://www.sec.gov/Archives/edgar/data/354647/") and period.startswith("2014") else None

    def subtotal(rows, period, tolerance):
        return filing_scope_subtotal(rows, period, tolerance, note)

    loans = STRESS.original_loans(tables, next(iter(assets)), period, annual=filing["form"] == "10-K",
                                  recovered=True, filing_scope_subtotal=subtotal)
    if loans is None:
        return {"status": "consolidated-loan-and-allowance-balance-unavailable"}
    if loans["method"] == "balance-sheet-loans-with-dated-covered-loan-note":
        loans["coveredLoanNote"] = note
    tags = {field: {tag: [int(amount) for amount in sorted(amounts)] for tag in field_tags if (amounts := values(tag))}
            for field, field_tags in STRESS.TAG_FIELDS.items()}
    loans["corroboratingCompanyFactTags"] = {field: [
        tag for tag, amounts in tagged.items() if amounts == [Decimal(str(loans[field])) * 1_000]]
        for field, tagged in tags.items()}
    return {"status": "reconciled-original-balance-sheet", **loans, "taggedCandidatesUsd": tags}


def original_document(filing, cik, docs):
    document = docs[filing["accession"]]
    if (not filing["source"].startswith(f"https://www.sec.gov/Archives/edgar/data/{int(cik)}/")
            or document["source"] != filing["source"]):
        raise ValueError(f"Original filing disagrees with cohort issuer or source: {filing['accession']}")
    raw = SOURCE.archived(document["compressedSha256"])
    if SOURCE.digest(raw) != document["originalSha256"]:
        raise ValueError(f"Original SEC disclosure has changed: {filing['accession']}")
    return raw, document


def regulatory_report(directory, period, regulator):
    expected = PARENT.CHICAGO_2019.get(period)
    if period in regulator["sources"]:
        expected = regulator["sources"][period]["archive"]["sha256"]
    if expected is None:
        return {}, None
    _, reports, pin = PARENT.REGULATORY.read_reports(directory, period)
    if pin["archive"]["sha256"] != expected:
        raise ValueError(f"Regulatory file differs from the frozen archive: {period}")
    return reports, pin


def regulatory_capital(reports, rssd, period):
    if not reports:
        return None, "period-archive-unavailable"
    if rssd not in reports:
        return None, "parent-absent-from-period-archive"
    try:
        return PARENT.historical_capital(reports[rssd], rssd, period), "reconciled"
    except (ArithmeticError, KeyError, ValueError):
        return None, "archive-capital-fields-do-not-reconcile"


def replay(directory):
    hashes = {}

    def receipt(name):
        data, hashes[name] = SOURCE.receipt(name)
        return data

    credit, frozen, regulator = (receipt(name) for name in (CREDIT, FUNDAMENTALS, REGULATORY))
    docs = {}
    for name, field in SOURCES.items():
        docs.update(json.loads(SOURCE.archived(receipt(name)[field])))
    docs.update(receipt(SUPPLEMENT)["restoredOriginals"])
    for name in (FUNDAMENTALS, SUPPLEMENT, *SOURCES):
        if credit["dependencySha256"][name] != hashes[name]:
            raise ValueError(f"Expanded credit archive no longer matches its frozen input {name}")

    points, counts, by_history = defaultdict(list), Counter(), defaultdict(dict)
    for case in json.loads(SOURCE.archived(credit["detail"])):
        for sleeve, provision in case["consolidatedCreditProvision"].items():
            filing = provision["periodComponents"]["current"]["filing"]
            points[filing["periodEnd"]].append((case, sleeve, filing))
    sources, output, companies = {}, [], {}
    for period, entries in sorted(points.items()):
        reports, pin = regulatory_report(directory, period, regulator)
        if pin is not None:
            sources[period] = pin
        for case, sleeve, filing in sorted(entries, key=lambda item: (item[0]["cik"], item[0]["decisionAt"], item[1])):
            ticker, cik, rssd, decision = (case[key] for key in ("ticker", "cik", "holdingCompanyRssd", "decisionAt"))
            if cik not in companies:
                company = json.loads(SOURCE.archived(frozen["sources"][cik]["facts.json.gz"]))
                if int(company["cik"]) != int(cik):
                    raise ValueError(f"SEC Company Facts issuer differs from frozen filing: {cik}")
                companies[cik] = company
            company = companies[cik]
            if sleeve == "formation" and not PARENT.before_decision(filing, decision):
                raise ValueError(f"Formation uses an unavailable filing: {filing['accession']}")
            raw, pin = original_document(filing, cik, docs)
            tables = SOURCE.TABLES.FilingTables(raw).tables
            original = filing_capital(tables, raw, ticker, company["entityName"], period)
            capital, regulatory_status = regulatory_capital(reports, rssd, period)
            differences = PARENT.compare(capital, original) if capital and original["ratioPct"] is not None else None
            loans = loan_exposure(tables, company["facts"]["us-gaap"], filing)
            regime = PARENT.LEGACY if period.startswith("2014") else PARENT.CET1
            portfolio = loans.get("loansBeforeAllowanceUsdThousands")
            charter_quarter = case["bankCharters"][0 if sleeve == "formation" else -1]
            if charter_quarter["period"] != period:
                raise ValueError(f"Charter and original parent periods differ: {filing['accession']}")
            charter = sum(row["grossLoansUsdThousands"] for row in charter_quarter["bankCharters"])
            sale_loans = loans.get("separatelyReportedLoansHeldForSaleUsdThousands")
            difference = STRESS.as_number(Decimal(str(portfolio)) - charter) if portfolio is not None else None
            sale_inclusive = (STRESS.as_number(Decimal(str(difference)) + Decimal(str(sale_loans)))
                              if sale_loans is not None else None)
            stress = (STRESS.sensitivities(original, regime, portfolio) if portfolio is not None or regime == PARENT.LEGACY
                      else {"status": "consolidated-original-loan-exposure-unavailable"})
            history = by_history[decision, cik]
            if sleeve in history:
                raise ValueError(f"Duplicate expanded capital endpoint: {cik} {sleeve} {decision}")
            history[sleeve] = (regime, stress, original["ratioPct"] is not None or capital is not None)
            counts["endpointsReviewed"] += 1
            counts["originalFiledRatios"] += original["ratioPct"] is not None
            counts["originalFiledAmounts"] += original["capitalUsdThousands"] is not None
            counts["originalFiledExactRiskWeightedAssets"] += original["riskWeightedAssetsUsdThousands"] is not None
            counts["regulatoryArchiveEndpoints"] += capital is not None
            counts["originalAndArchiveDisagreements"] += bool(differences)
            counts["parentRatiosAvailableFromOriginalOrArchive"] += original["ratioPct"] is not None or capital is not None
            counts["loanBalancesVerified"] += portfolio is not None
            counts["loanAmountsDifferFromCharters"] += difference is not None and difference != 0
            counts["loanDifferencesClosedIncludingHeldForSale"] += bool(difference and sale_inclusive == 0)
            counts[stress["status"]] += 1
            output.append({"ticker": ticker, "cik": cik, "rssd": rssd, "decisionAt": decision, "sleeve": sleeve,
                           "period": period, "regime": regime, "filing": filing, "publicBeforeFormation": sleeve == "formation",
                           "originalSha256": pin["originalSha256"], "compressedSha256": pin["compressedSha256"],
                           "originalSecCapital": original, "frY9cArchive": capital, "frY9cArchiveStatus": regulatory_status,
                           "differencesFromFrY9cArchive": differences, "originalSecLoans": loans,
                           "insuredCharterSumGrossLoansUsdThousands": charter,
                           "parentMinusCharterGrossLoansUsdThousands": difference,
                           "parentIncludingReportedHeldForSaleMinusCharterGrossLoansUsdThousands": sale_inclusive,
                           "sensitivity": stress})
    if any(set(sleeves) != {"formation", "target"} for sleeves in by_history.values()):
        raise ValueError("Incomplete expanded bank history")
    counts["historiesReviewed"] = len(by_history)
    counts["historiesWithParentRatiosAtBothEndpoints"] = sum(
        all(available for _, _, available in sleeves.values()) for sleeves in by_history.values())
    counts["historiesWithCet1ScenariosAtBothEndpoints"] = sum(
        all("scenarios" in stress for _, stress, _ in sleeves.values()) for sleeves in by_history.values())
    counts["distinctIssuers"] = len(companies)
    return {"schemaVersion": 1, "mode": "filing-scope-consolidated-parent-capital-and-credit-loss-sensitivity",
            "dependencySha256": hashes, "counts": dict(counts), "regulatorySources": sources,
            "policy": "Use the original consolidated holding-company capital and loan balances. "
                      "Charge 100 and 300 basis points of the pre-allowance portfolio against CET1 at fixed risk-weighted "
                      "assets, giving no offsets. Preserve charter, legacy Tier 1, and retrospective FR Y-9C evidence separately. "
                      "An FR Y-9C archive observation cannot supply an original filing input. "
                      "Keep each missing filing component and cross-source disagreement in the paired denominator.",
            "detail": SOURCE.store(output)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, default=Path(".valuation-backtest/bank-roster/regulatory"))
    parser.add_argument("--output", type=Path, default=Path("research/valuation/bank-filing-scope-parent-receipt.json"))
    args = parser.parse_args()
    result = replay(args.directory)
    args.output.write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps(result["counts"], indent=2))
