"""Replay call-report loan losses and capital on the reconciled banking histories."""

import argparse
from collections import Counter
from decimal import Decimal, ROUND_HALF_UP
from functools import lru_cache
import gzip
import importlib.util
import json
from pathlib import Path
import re
from urllib.parse import urlencode
from urllib.request import Request, urlopen


HERE = Path(__file__).resolve()
SPEC = importlib.util.spec_from_file_location("bank_scope", HERE.with_name("valuation-research-bank-scope.py"))
SCOPE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SCOPE)
SOURCE = SCOPE.SOURCE
SCOPE_NAME = "bank-outcome-scope-receipt"
RELATIONSHIPS = "bank-subsidiaries-receipt"
FOUNDATION = "bank-fundamentals-freeze"
OUTCOMES = "bank-fundamentals-observed"
ACQUISITIONS = "bank-acquisition-receipt"
TANGIBLE = "bank-tangible-receipt"
AMORTIZATION = "bank-amortization-receipt"
RECOVERED = "bank-tangible-recovery-receipt"
RECOVERED_EQUITY = "bank-recovered-equity-rollforward-receipt"
FILING_SCOPE_EQUITY = "bank-filing-scope-equity-rollforward-receipt"
TANGIBLE_SCOPE = "bank-tangible-supplement-receipt"
ACCOUNTING_SCOPE = "bank-filing-scope-recovery-receipt"
FDIC = "https://api.fdic.gov/banks"
CITY = "https://www.sec.gov/Archives/edgar/data/726854/000072685423000156/chco-20230930.htm"
RENASANT = "https://www.sec.gov/Archives/edgar/data/715072/000071507225000211/rnst-20250630.htm"
FIELDS = ("CERT,REPDTE,RSSDID,RSSDHCR,ASSET,LNLSGR,LNLSNET,LNATRES,NALNLS,P9LNLS,NCLNLS,ELNATR,"
          "NTLNLS,NTLNLSQ,DRLNLS,CRLNLS,RBCT1C,RBCT1CER,RBCT1,RBC1RWAJ,RWAJ,CBLRIND")
FIELD_TITLES = {
    "LNLSGR": "LOANS AND LEASES-TOTAL", "LNLSNET": "LOANS AND LEASES-NET", "LNATRES": "ALLOW FOR LOANS LOSS ADJUSTED",
    "NALNLS": "NONACCRUAL-LOANS & LEASES", "P9LNLS": "90+ DAYS P/D-LOANS & LEASES",
    "ELNATR": "PROVISIONS FOR CREDIT LOSSES", "NTLNLS": "TOTAL LN&LS NET CHARGE-OFFS",
    "NTLNLSQ": "TOTAL LN&LS NET CHARGE-OFFS QUARTERLY", "RWAJ": "RWA-ADJUST-PCA-T1 & CET1 RATIO",
    "RBCT1C": "RC-R COMMON EQ TIER 1 CAPITAL", "RBCT1CER": "COMMON EQUITY TIER 1 RATIO",
    "RBCT1": "TIER 1 RBC-PCA", "RBC1RWAJ": "TIER 1 RBC RATIO-PCA", "CBLRIND": "Community Bank Ratio",
}
BLOCKS = [("early", "2014-03-31", "2019-12-31"), ("late", "2020-03-31", "2025-12-31")]
SHOCK_BPS = (100, 300)
PROVISION = ("ProvisionForLoanLeaseAndOtherLosses", "ProvisionForLoanAndLeaseLosses", "ProvisionForLoanLossesExpensed")
NET_INTEREST = re.compile(r"net interest income(?: \(loss\))?", re.I)
INTEREST_AFTER_PROVISION = re.compile(r"net interest income(?: \(loss\))? after provision for (?:credit|loan) losses", re.I)
FILED_PROVISION = re.compile(r"provision for (?:credit|loan) losses", re.I)
SPLIT_PROVISION = re.compile(
    r"(?:\(reversal of\) )?provision(?: for)? (?:\(reversal of\) )?"
    r"(?:(?:other |loan )?credit losses(?: on (?:loans HFI|unfunded commitments))?|loan losses|unfunded commitments)", re.I)
AFTER_SPLIT_PROVISION = re.compile(
    r"net interest income(?: \(loss\))? after provisions? for (?:credit|loan) losses", re.I)


def rate(numerator, denominator):
    if denominator <= 0:
        return None
    return str((Decimal(numerator) * 100 / Decimal(denominator)).quantize(Decimal("0.0001"), rounding=ROUND_HALF_UP))


def scenario(numerator, risk_weighted_assets, loans, loss_basis_points):
    loss = Decimal(str(loans)) * loss_basis_points / 10_000
    return {"lossBasisPointsOfGrossLoans": loss_basis_points, "lossUsdThousands": format(loss.normalize(), "f"),
            "remainingCet1RatioPct": rate(Decimal(numerator) - loss, risk_weighted_assets)}


def capital(row):
    if row["CBLRIND"] == 1:
        return {"status": "fdic-cblr-indicator-without-risk-weighted-assets", "riskBasedSensitivity": None}
    legacy = row["REPDTE"][:4] == "2014" and row["RBCT1C"] == 0 and row["RBCT1CER"] == 0
    measure = "pre-basel-iii-tier-one" if legacy else "reported-basel-iii-cet1"
    numerator, reported = (row["RBCT1"], row["RBC1RWAJ"]) if legacy else (row["RBCT1C"], row["RBCT1CER"])
    denominator = row["RWAJ"]
    if (not all(isinstance(value, (int, float)) for value in (numerator, reported, denominator)) or
            denominator <= 0 or numerator == reported == 0):
        return {"status": "risk-based-capital-unavailable", "regime": measure, "riskBasedSensitivity": None}
    # Compare at the call report's 0.01 percentage point precision.
    ratio = Decimal(numerator) * 100 / Decimal(denominator)
    if ratio.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP) != Decimal(str(reported)):
        return {"status": "reported-ratio-does-not-close", "regime": measure,
                "regulatoryCapitalUsdThousands": numerator, "riskWeightedAssetsUsdThousands": denominator,
                "reportedRatioPct": str(reported), "reconstructedRatioPct": rate(numerator, denominator),
                "riskBasedSensitivity": None}
    return {"status": "reconciled", "regime": measure, "regulatoryCapitalUsdThousands": numerator,
            "riskWeightedAssetsUsdThousands": denominator, "reportedRatioPct": str(reported),
            "reconstructedRatioPct": rate(numerator, denominator),
            "riskBasedSensitivity": None if legacy or row["LNLSGR"] <= 0 else [
                scenario(numerator, denominator, row["LNLSGR"], shock) for shock in SHOCK_BPS]}


def quarter_credit(current, previous):
    first = current["REPDTE"][4:6] == "03"
    if not first and not previous:
        return None
    baseline_net = 0 if first else previous["NTLNLS"]
    baseline_provision = 0 if first else previous["ELNATR"]
    net = current["NTLNLS"] - baseline_net
    return {"netChargeoffsFromReportedYtdUsdThousands": net,
            "fdicStandaloneQuarterNetChargeoffsUsdThousands": current["NTLNLSQ"],
            "standaloneMinusYtdDifferenceUsdThousands": current["NTLNLSQ"] - net,
            "creditLossProvisionFromReportedYtdUsdThousands": current["ELNATR"] - baseline_provision}


def original_rows(data, clause, certs, start, end):
    meta = data["meta"]
    rows = [entry["data"] for entry in data["data"]]
    if (data["totals"]["count"] != len(rows) or meta["total"] != len(rows) or len(rows) >= 500 or
            meta["parameters"]["filters"] != clause or meta["parameters"]["fields"] != FIELDS):
        raise ValueError("FDIC financial results do not match the registered query")
    by_date = {}
    for row in rows:
        period, cert = row["REPDTE"], row["CERT"]
        validated = f"{period[:4]}-{period[4:6]}-{period[6:8]}"
        if (cert not in certs or not start <= validated <= end or SCOPE.day(validated) != validated or
                row["ID"] != f"{cert}_{period}" or (cert, validated) in by_date):
            raise ValueError(f"Unexpected FDIC credit or capital row: {row}")
        if (row["DRLNLS"] - row["CRLNLS"] != row["NTLNLS"] or
                row["LNLSGR"] - row["LNATRES"] != row["LNLSNET"] or
                row["NALNLS"] + row["P9LNLS"] != row["NCLNLS"]):
            raise ValueError(f"Call-report loan balances or losses disagree within {row['ID']}")
        by_date[cert, validated] = row
    return by_date


def filed_provision(tables, before, after, expected):
    candidates = []
    for table_number, table in tables:
        for idx, (opening, provision, closing) in enumerate(zip(table, table[1:], table[2:])):
            if (not (opening and provision and closing) or not NET_INTEREST.fullmatch(opening[0][2]) or
                    not FILED_PROVISION.fullmatch(provision[0][2]) or not INTEREST_AFTER_PROVISION.fullmatch(closing[0][2])):
                continue
            values = []
            for row in (opening, provision, closing):
                values.append({col: result[0] for j, (col, _, _) in enumerate(row[1:])
                               if (result := SOURCE.TABLES.number(row[1:], j)) is not None})
            left, expense, right = values
            for column in left.keys() & expense.keys() & right.keys():
                for scale in (1, 1_000, 1_000_000):
                    actual = expense[column] * scale
                    if (left[column] * scale, right[column] * scale) == (before, after) and (
                            actual == expected or abs(actual - expected) == scale and scale > 1):
                        candidates.append({"amountUsd": int(actual), "table": table_number, "row": idx + 2, "column": column + 1,
                                           "netInterestDifferenceUsd": int(expected), "displayScale": scale})
    if len({item["amountUsd"] for item in candidates}) != 1:
        return None
    return candidates[0]


def filed_split_provision(tables, before, after, expected):
    candidates = []
    for table_number, table in tables:
        rows = [(i, row) for i, row in enumerate(table, 1) if row]
        for i, (_, opening) in enumerate(rows):
            if not NET_INTEREST.fullmatch(opening[0][2]):
                continue
            lines = rows[i + 1:i + 7]
            close = next((k for k, (_, row) in enumerate(lines) if AFTER_SPLIT_PROVISION.fullmatch(row[0][2])), None)
            if close is None or close < 2:
                continue
            components = lines[:close]
            if not all(SPLIT_PROVISION.fullmatch(row[0][2]) for _, row in components):
                continue
            closing = lines[close][1]
            values = []
            for row in [opening, *(row for _, row in components), closing]:
                values.append({column: item[0] for j, (column, _, _) in enumerate(row[1:])
                               if (item := SOURCE.TABLES.number(row[1:], j)) is not None})
            for column in sorted(set.intersection(*(set(row) for row in values))):
                first, *provisions, last = [row[column] for row in values]
                has_printed_total = FILED_PROVISION.fullmatch(components[-1][1][0][2]) and len(provisions) > 2
                if has_printed_total:
                    *provisions, printed_total = provisions
                    if sum(provisions) != printed_total:
                        continue
                for scale in (1, 1_000, 1_000_000):
                    if (first * scale, last * scale, sum(provisions) * scale) != (before, after, expected):
                        continue
                    candidates.append({"amountUsd": int(expected), "table": table_number, "column": column + 1,
                                       "netInterestDifferenceUsd": int(expected), "displayScale": scale,
                                       "filedComponents": [{"row": n, "label": row[0][2], "amountUsd": int(value * scale)}
                                                           for (n, row), value in zip(components, provisions)]})
    return candidates[0] if len({item["amountUsd"] for item in candidates}) == 1 else None


def issuer_provision(gaap, filing, start, end, statement):
    access = filing["accession"]

    def values(tag):
        return SOURCE.fact_values(gaap, tag, "USD", access, start, end)

    tagged = {tag: values(tag) for tag in (*PROVISION, "ProvisionForOtherCreditLosses")}
    tagged = {tag: next(iter(v)) for tag, v in tagged.items() if len(v) == 1}
    before, after = values("InterestIncomeExpenseNet"), values("InterestIncomeExpenseAfterProvisionForLoanLoss")
    if len(before) != 1 or len(after) != 1:
        return {"status": "net-interest-basis-not-explicit", "taggedCandidates": {tag: int(v) for tag, v in tagged.items()}}
    change = min(before) - min(after)
    matches = [[tag] for tag in PROVISION if tagged.get(tag) == change]
    other = "ProvisionForOtherCreditLosses"
    if other in tagged:
        matches.extend([tag, other] for tag in PROVISION[1:] if tag in tagged and tagged[tag] + tagged[other] == change)
    if matches:
        return {"status": "tied-to-net-interest-before-and-after-provision", "amountUsd": int(change), "tagMatches": matches}
    pin, tables = statement(access, filing["source"])
    raw = filed_provision(tables, min(before), min(after), change)
    if raw:
        return {"status": "filed-provision-row-tied-to-net-interest", **raw, "originalStatement": pin}
    split = filed_split_provision(tables, min(before), min(after), change)
    if split:
        return {"status": "filed-provision-components-tied-to-net-interest", **split, "originalStatement": pin}
    return {"status": "no-provision-tied-to-income-statement", "netInterestDifference": int(change),
            "taggedCandidates": {tag: int(v) for tag, v in tagged.items()}}


def parent_window(gaap, row, field, decision, statement):
    details = {}
    windows = SOURCE.window(row, field)
    for role, filing, start, end, quarters, _ in windows:
        side = "formation" if field == "filing" else "target"
        if not SOURCE.safe_source(row["cik"], filing) or not SOURCE.eligible(filing, decision, side):
            raise ValueError(f"Parent loss statement falls outside the original vintage: {filing['accession']}")
        details[role] = {"filing": filing, "periodStart": start, "periodEnd": end,
                         **issuer_provision(gaap, filing, start, end, statement)}
    total = None
    if all("amountUsd" in part for part in details.values()):
        if set(details) == {"current"} and windows[0][4] == 4:
            total = details["current"]["amountUsd"]
        elif set(details) == {"current", "annual", "comparative"}:
            total = details["current"]["amountUsd"] + details["annual"]["amountUsd"] - details["comparative"]["amountUsd"]
    return {"periodComponents": details, "trailingProvisionUsd": total}


def rows_by_cohort(details, collection):
    return {(cohort["decisionAt"], row["cik"], row["key"]): row for cohort in details for row in cohort[collection]}


def implied_rwa(requirements):
    """Intersect denominators consistent with regulatory requirement amounts printed to $1,000."""
    lows, highs = [], []
    for amount, pct in requirements:
        if amount <= 0 or pct <= 0:
            raise ValueError("Regulatory requirement amounts and percentages must be positive")
        rate_fraction = pct / 100
        lows.append((amount - Decimal("0.5")) / rate_fraction)
        highs.append((amount + Decimal("0.5")) / rate_fraction)
    low, high = max(lows), min(highs)
    if low >= high:
        raise ValueError("The filed capital requirements imply conflicting risk-weighted assets")
    return low, high


def capital_table_rows(text, label):
    # Each row has an actual amount/ratio followed by two requirement amounts/ratios.
    pattern = (r"\$? ?([\d,]+) ([\d.]+) ?%? \$? ?([\d,]+) ([\d.]+) ?%? "
               r"\$? ?([\d,]+) ([\d.]+) ?%?")
    found = re.search(label + " " + pattern, text, re.I)
    if not found:
        raise ValueError(f"Missing original regulatory capital row: {label}")
    return [(Decimal(found[i].replace(",", "")), Decimal(found[i + 1])) for i in (1, 3, 5)]


def filed_capital(text, labels):
    rows = [capital_table_rows(text, label) for label in labels]
    (cet1, ratio), *_ = rows[0]
    low, high = implied_rwa([pair for row in rows for pair in row[1:]])
    unit = Decimal(1).scaleb(ratio.as_tuple().exponent)
    if any((cet1 * 100 / endpoint).quantize(unit, rounding=ROUND_HALF_UP) != ratio for endpoint in (low, high)):
        raise ValueError("The filed CET1 amount lies outside the published ratio precision")
    return {"filedCet1UsdThousands": int(cet1), "filedCet1RatioPct": str(ratio),
            "rwaLowerBoundUsdThousands": str(low.quantize(Decimal("0.0001"))),
            "rwaUpperBoundUsdThousands": str(high.quantize(Decimal("0.0001")))}


def review_capital(rows, regulatory, sec_documents, raw):
    chco = gzip.decompress(raw("chco-20230930.htm.gz", CITY))
    city = " ".join(SOURCE.NOTES.visible_blocks(chco))
    date_pattern = re.search(r"September 30, 2023 Actual Minimum Required - Basel III", city)
    if not date_pattern or "The Company and its subsidiary bank do not have any immediate plans to elect to use" not in city:
        raise ValueError("City Holding's original capital regime disclosure changed")
    city_table = city[date_pattern.start():date_pattern.start() + 1_650].split("December 31, 2022")[0]
    city_bank = filed_capital(city_table, [r"City National Bank", r"Tier I Capital.{0,155}City National Bank",
                                        r"Total Capital.{0,155}City National Bank"])
    city_row = rows[17735, "2023-09-30"]
    if city_row["CBLRIND"] != 1 or city_row["RWAJ"] != 0 or city_row["RBCT1C"] != city_bank["filedCet1UsdThousands"]:
        raise ValueError("The previously flagged City National regulatory row changed")
    regulatory[city_row["ID"]]["status"] = "fdic-cblr-flag-conflicts-with-filed-risk-based-capital"

    doc = sec_documents[RENASANT]
    body = SOURCE.archived(doc["compressedSha256"])
    if SOURCE.digest(body) != doc["originalSha256"]:
        raise ValueError("Original Renasant capital table checksum differs")
    text = " ".join(SOURCE.NOTES.visible_blocks(body))
    dates = re.search(r"June 30, 2025 Renasant Corporation: Risk-based capital ratios: Common equity tier 1 capital ratio", text)
    if not dates:
        raise ValueError("The original June Renasant capital table moved")
    section = text[dates.end():dates.end() + 1_600].split("December 31, 2024")[0]
    parent_section, bank_section = section.split("Renasant Bank: Risk-based capital ratios:", 1)
    measures = [r"Common equity tier 1 capital ratio", r"Tier 1 risk-based capital ratio", r"Total risk-based capital ratio"]
    parent = filed_capital("Common equity tier 1 capital ratio " + parent_section.lstrip(), measures)
    bank = filed_capital(bank_section, measures)
    rnst_row = rows[12437, "2025-06-30"]
    if (bank["filedCet1UsdThousands"] != rnst_row["RBCT1C"] or bank["filedCet1RatioPct"] == str(rnst_row["RBCT1CER"]) or
            Decimal(bank["rwaLowerBoundUsdThousands"]) <= rnst_row["RWAJ"] <= Decimal(bank["rwaUpperBoundUsdThousands"])):
        raise ValueError("The previously flagged Renasant denominator difference changed")
    return {
        city_row["ID"]: {"source": CITY, "originalSha256": SOURCE.digest(chco), "filedBank": city_bank,
                         "fdicCblrIndicator": city_row["CBLRIND"], "fdicRiskWeightedAssetsUsdThousands": city_row["RWAJ"]},
        rnst_row["ID"]: {"source": RENASANT, "originalSha256": doc["originalSha256"], "filedBank": bank,
                         "filedHoldingCompany": parent, "fdicBankCet1RatioPct": str(rnst_row["RBCT1CER"]),
                         "fdicBankRiskWeightedAssetsUsdThousands": rnst_row["RWAJ"]},
    }


def replay(args):
    pins, deps = {}, {}
    filing_scope = getattr(args, "filing_scope", False)
    recovered = args.recovered or filing_scope

    def receipt(name):
        found, deps[name] = SOURCE.receipt(name)
        return found

    scope, relations = receipt(SCOPE_NAME), receipt(RELATIONSHIPS)
    original, targets, acquisitions = receipt(FOUNDATION), receipt(OUTCOMES), receipt(ACQUISITIONS)
    tangible, amortization = receipt(TANGIBLE), receipt(AMORTIZATION)
    if (scope["dependencySha256"][RELATIONSHIPS] != deps[RELATIONSHIPS] or
            scope["dependencySha256"][FOUNDATION] != deps[FOUNDATION] or
            scope["dependencySha256"][OUTCOMES] != deps[OUTCOMES] or
            scope["dependencySha256"][TANGIBLE] != deps[TANGIBLE] or
            acquisitions["dependencySha256"][SCOPE_NAME] != deps[SCOPE_NAME]):
        raise ValueError("Credit and capital inputs differ from the frozen bank evidence")
    former = rows_by_cohort(json.loads(SOURCE.archived(original["detail"])), "rows")
    latter = rows_by_cohort((cohort for cohort in json.loads(SOURCE.archived(targets["detail"])) if cohort["horizon"] == 5), "cases")
    linkage = {(cohort["decisionAt"], row["cik"]): row for cohort in json.loads(SOURCE.archived(relations["detail"]))
               for row in cohort["issuers"]}
    scopes = [(cohort, row) for cohort in json.loads(SOURCE.archived(scope["detail"])) for row in cohort["cases"]]
    recovered_equity = None
    if filing_scope:
        equity_spec = importlib.util.spec_from_file_location(
            "bank_interim_equity", HERE.with_name("valuation-research-bank-interim-equity.py"))
        equity = importlib.util.module_from_spec(equity_spec)
        equity_spec.loader.exec_module(equity)
        tangible_scope, accounting_scope, earlier, recovered_equity = (
            receipt(name) for name in (TANGIBLE_SCOPE, ACCOUNTING_SCOPE, RECOVERED_EQUITY, FILING_SCOPE_EQUITY))
        if any(recovered_equity["dependencySha256"][name] != deps[name]
               for name in (TANGIBLE_SCOPE, ACCOUNTING_SCOPE, RECOVERED_EQUITY)):
            raise ValueError("The new credit cohort differs from the frozen equity archive")
        new_cohorts, _ = equity.additional_cohorts(tangible_scope, accounting_scope, earlier)
        tangible_pairs = {(cohort["decisionAt"], row["cik"]): row for cohort in new_cohorts for row in cohort["cases"]}
        eligible = [(cohort, row) for cohort, row in scopes if (cohort["decisionAt"], row["cik"]) in tangible_pairs]
    elif args.recovered:
        recovered, recovered_equity = receipt(RECOVERED), receipt(RECOVERED_EQUITY)
        if (recovered["dependencySha256"][SCOPE_NAME] != deps[SCOPE_NAME] or
                recovered_equity["dependencySha256"][RECOVERED] != deps[RECOVERED]):
            raise ValueError("The recovered credit cohort differs from the frozen book and scope receipts")
        tangible_pairs = {(cohort["decisionAt"], row["cik"]): row
                          for cohort in json.loads(SOURCE.archived(recovered["detail"])) for row in cohort["cases"]
                          if row["additionalMatchedHistory"]}
        equity_keys = {(row["decisionAt"], row["cik"]) for row in json.loads(SOURCE.archived(recovered_equity["detail"]))
                       if row["tangibleCommonEquityBridge"] is not None}
        if len(tangible_pairs) != recovered["additionalMatchedHistories"] or set(tangible_pairs) != equity_keys:
            raise ValueError("The recovered book paths do not match the recovered credit cohort")
        eligible = [(cohort, row) for cohort, row in scopes if (cohort["decisionAt"], row["cik"]) in tangible_pairs]
        if any(row["tangibleEarningsAndBankLinks"] for _, row in eligible):
            raise ValueError("The recovered credit cohort overlaps the original cohort")
    else:
        eligible = [(cohort, row) for cohort, row in scopes if row["tangibleEarningsAndBankLinks"]]
        tangible_pairs = {(cohort["decisionAt"], row["cik"]): row
                           for cohort in json.loads(SOURCE.archived(tangible["detail"])) for row in cohort["cases"]
                           if row["bothBankLinksAndEarnings"] and all(
                               row[s]["status"] == "reconciled" for s in ("formation", "target"))}
    if set(tangible_pairs) != {(cohort["decisionAt"], row["cik"]) for cohort, row in eligible}:
        raise ValueError("The credit roster differs from the frozen tangible histories")
    original_review = json.loads(args.source_receipt.read_text()) if args.source_receipt else None
    if original_review and original_review["dependencySha256"] != deps:
        raise ValueError("Replay uses different frozen bank credit dependencies")
    sec_documents = {}
    doc_sets = [amortization["documents"], tangible["documents"]]
    if recovered_equity:
        doc_sets.append(recovered_equity["sources"])
    for doc_set in doc_sets:
        for doc in json.loads(SOURCE.archived(doc_set)).values():
            sec_documents[doc["source"]] = doc
            if exhibit := doc.get("incorporatedExhibit"):
                sec_documents[exhibit["source"]] = exhibit

    @lru_cache(maxsize=4)
    def statement(access, url):
        if url not in sec_documents:
            return None, []
        doc = sec_documents[url]
        raw = SOURCE.archived(doc["compressedSha256"])
        if SOURCE.digest(raw) != doc["originalSha256"]:
            raise ValueError(f"Original SEC credit statement changed: {access}")
        return {key: doc[key] for key in ("source", "compressedSha256", "originalSha256")}, list(
            enumerate(SOURCE.TABLES.FilingTables(raw).tables, 1))

    def raw(name, url):
        if original_review:
            pin = original_review["sources"][name]
            if pin["source"] != url:
                raise ValueError(f"Original regulatory request differs: {name}")
            body = SCOPE.SDI.load_body(pin)
        else:
            path = args.directory / name
            if args.fetch and not path.exists():
                with urlopen(Request(url, headers={"User-Agent": "AmberStocks research@amberstocks.com"}), timeout=20) as response:
                    body = response.read()
                path.write_bytes(body)
            body = path.read_bytes()
        pins[name] = SCOPE.pin_raw(body, url)
        return body

    definitions = raw("risview_properties.yaml", f"{FDIC}/docs/risview_properties.yaml").decode()
    for key, title in FIELD_TITLES.items():
        if not re.search(rf"^      {key}:\n        title: {re.escape(title)}\s*$", definitions, re.M):
            raise ValueError(f"FDIC field label differs from the registered measure: {key}")
    rows, vintages = {}, set()
    for block, start, end in BLOCKS:
        certs = sorted({cert for cohort, row in eligible if start <= cohort["formationFiscalPeriod"] <= end
                        for membership in row["certificatesByQuarter"].values() for cert in membership})
        batches = [certs[i:i + 16] for i in range(0, len(certs), 16)] if filing_scope else [certs]
        for part, certificates in enumerate(batches, 1):
            clause = f"CERT:({' OR '.join(map(str, certificates))}) AND REPDTE:[{start.replace('-', '')} TO {end.replace('-', '')}]"
            params = urlencode({"filters": clause, "fields": FIELDS, "limit": "500", "format": "json"})
            filename = f"{block}-{part:02}.json" if filing_scope else block + ".json"
            dataset = json.loads(raw(filename, f"{FDIC}/financials?{params}"))
            rows.update(original_rows(dataset, clause, certificates, start, end))
            index = dataset["meta"]["index"]
            vintages.add((index["name"], index["createTimestamp"]))
    if len(vintages) != 1:
        raise ValueError("Bank credit history mixed original FDIC index vintages")

    @lru_cache(maxsize=6)
    def issuer(cik):
        facts = json.loads(SOURCE.archived(original["sources"][cik]["facts.json.gz"]))
        if int(facts["cik"]) != int(cik):
            raise ValueError(f"Original Company Facts do not match {cik}")
        return facts["facts"]["us-gaap"]

    output, counts = [], Counter()
    credit_discrepancies, regulatory = {}, {}
    for cohort, case in eligible:
        decision = cohort["decisionAt"]
        issuer_case = linkage[decision, case["cik"]]
        issuer_id = issuer_case["holdingCompanyRssd"]
        certs = case["certificatesByQuarter"]
        start, end = (cohort[key] for key in ("formationFiscalPeriod", "targetFiscalPeriod"))
        schedule = list(SCOPE.SDI.quarter_sessions(start, end))
        if len(schedule) != 21 or set(certs) != set(schedule):
            raise ValueError(f"Bank reporting window is incomplete for {decision} {case['cik']}")
        quarterly, previous, missing_movements = [], {}, []
        total_chargeoffs, total_provision = 0, 0
        for period in schedule:
            membership = certs[period]
            charters = []
            for cert in membership:
                call = rows[cert, period]
                if str(call["RSSDHCR"]) != issuer_id:
                    raise ValueError(f"Original holding-company identity differs at {call['ID']}")
                prior = (rows.get((cert, quarterly[-1]["period"])) if filing_scope and quarterly else previous.get(cert))
                if prior and prior["RSSDID"] != call["RSSDID"]:
                    raise ValueError(f"Charter's regulatory ID differs at {call['ID']}")
                movement = quarter_credit(call, prior)
                previous[cert] = call
                capital_row = regulatory.setdefault(call["ID"], capital(call))
                charters.append({"certificate": cert, "rssd": call["RSSDID"], "originalRowId": call["ID"],
                                 "grossLoansUsdThousands": call["LNLSGR"], "loanAllowanceUsdThousands": call["LNATRES"],
                                 "noncurrentLoansUsdThousands": call["NCLNLS"], "credit": movement, "bankCapital": capital_row})
                if quarterly:
                    if not movement:
                        if not filing_scope:
                            raise ValueError(f"Incomplete in-window quarter for {call['ID']}")
                        missing_movements.append(call["ID"])
                    else:
                        total_chargeoffs += movement["netChargeoffsFromReportedYtdUsdThousands"]
                        total_provision += movement["creditLossProvisionFromReportedYtdUsdThousands"]
                if movement and movement["standaloneMinusYtdDifferenceUsdThousands"]:
                    credit_discrepancies[call["ID"]] = movement
            quarterly.append({"period": period, "bankCharters": charters})
        position = tangible_pairs[decision, case["cik"]]
        row_key = decision, *SOURCE.key(position)
        if (former[row_key]["filing"] != position["formation"]["filing"] or
                latter[row_key]["target"] != position["target"]["filing"]):
            raise ValueError(f"The parent credit filing differs from the frozen tangible filing: {row_key}")
        accounts = {"formation": parent_window(issuer(case["cik"]), former[row_key], "filing", decision, statement),
                    "target": parent_window(issuer(case["cik"]), latter[row_key], "target", decision, statement)}
        counts["fiveYearCharterCreditPaths"] += not missing_movements
        counts["pairsWithConsolidatedTrailingProvision"] += all(row["trailingProvisionUsd"] is not None for row in accounts.values())
        counts["pairsWithExternalCombinations"] += case["externalBankCombination"]
        output.append({"decisionAt": decision, "cik": case["cik"], "ticker": case["ticker"], "holdingCompanyRssd": issuer_id,
                       "netChargeoffsFiveYearsUsdThousands": None if missing_movements else total_chargeoffs,
                       "provisionFiveYearsUsdThousands": None if missing_movements else total_provision,
                       "bankCharters": quarterly, "consolidatedCreditProvision": accounts,
                       "fdicTransactionIds": [event["transaction"] for event in case["fdicTransactions"]],
                       **({"originalPriorQuarterMissingFor": missing_movements} if missing_movements else {})})

    dispute = {}
    if credit_discrepancies and not recovered:
        [key] = credit_discrepancies
        if key != "5510_20140630":
            raise ValueError(f"Unreviewed signed credit difference: {key}")
        cfr = next(row for row in former.values() if row["cik"] == "0000039263" and row["filing"]["periodEnd"] == "2014-06-30")
        filing = cfr["filing"]
        sources = json.loads(SOURCE.archived(tangible["documents"]))
        source = sources[filing["accession"]]
        blocks = " ".join(SOURCE.NOTES.visible_blocks(SOURCE.archived(source["compressedSha256"])))
        if not re.search(r"Total \$ \(1,794 ?\) \$ \(3,764 ?\) \$ \(5,676 ?\)", blocks):
            raise ValueError("Cullen/Frost quarter and year-to-date filed loss table differs")
        dispute[key] = {**credit_discrepancies[key], "source": source, "filedConsolidatedQuarterUsdThousands": 1794,
                        "filedConsolidatedSixMonthsUsdThousands": 5676}
    capital_review = review_capital(rows, regulatory, sec_documents, raw) if not recovered else {}
    recovered_disputes = ({"standaloneQuarterDifferencesPendingSourceReview": credit_discrepancies}
                          if recovered else {})

    return {"schemaVersion": 1, "mode": "filing-scope-bank-charter-credit-and-capital" if filing_scope else (
            "recovered-bank-charter-credit-and-capital" if args.recovered else "bank-charter-credit-and-capital"),
            "dependencySha256": deps,
            "policy": "Keep insured charter reporting on its own basis and preserve original SEC consolidated provisioning "
                      "evidence. The refreshed FDIC history supplies descriptive evidence, separate from frozen decision inputs. "
                      "Quarterly charter flows use changes in reported year-to-date values. Apply fixed-denominator loss sensitivities "
                      "to reconciled FDIC CET1 amounts using zero tax benefit, earnings offset, reserve credit, and change in risk weights."
                      + (" Use the previous reporting quarter of the same charter when ownership changes." if filing_scope else ""),
            "regulatoryIndex": dict(zip(("name", "asOf"), next(iter(vintages)))),
            "counts": {**counts, "regulatoryCapitalRows": len(regulatory), "regulatoryCapitalStatus": dict(sorted(Counter(
                entry["status"] for entry in regulatory.values()).items())),
                "charterQuartersModeledWithCet1Sensitivity": sum(bool(entry["riskBasedSensitivity"]) for entry in regulatory.values()),
                "charterQuartersWithPreBaselIiiTierOne": sum(
                    entry.get("regime") == "pre-basel-iii-tier-one" for entry in regulatory.values()),
                "standaloneQuarterDiscrepancies": len(credit_discrepancies)},
            "sources": pins, "reviewedCreditDiscrepancies": dispute, "reviewedCapitalDiscrepancies": capital_review,
            **recovered_disputes,
            "detail": SOURCE.store(output)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path)
    parser.add_argument("--source-receipt", type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--fetch", action="store_true")
    cohort = parser.add_mutually_exclusive_group()
    cohort.add_argument("--recovered", action="store_true")
    cohort.add_argument("--filing-scope", action="store_true")
    args = parser.parse_args()
    if args.directory is None:
        args.directory = Path(".valuation-backtest/bank-roster") / (
            "filing-scope-credit" if args.filing_scope else "recovered-credit" if args.recovered else "credit")
    if args.fetch:
        args.directory.mkdir(parents=True, exist_ok=True)
    report = replay(args)
    args.output.write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report["counts"], sort_keys=True))
