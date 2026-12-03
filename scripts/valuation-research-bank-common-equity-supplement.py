"""Recover missing parent common book from original KRE statements on the frozen dates."""

import argparse
from collections import Counter
from functools import lru_cache
import importlib.util
import json
from pathlib import Path


HERE = Path(__file__).resolve()


def load(name):
    spec = importlib.util.spec_from_file_location(name, HERE.with_name(name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


TANGIBLE = load("valuation-research-bank-tangible-recovery")
BOOK = load("read-valuation-bank-common-equity")
SOURCE, TABLES = TANGIBLE.SOURCE, TANGIBLE.TABLES
FREEZE, OBSERVED, SHARES = "bank-fundamentals-freeze", "bank-fundamentals-observed", "bank-share-bridge-receipt"
BANK_EARNINGS = "bank-earnings-bridge-receipt"
SIDES = ("formation", "target")
BOOK_FACTS = ("Assets", "Liabilities", "StockholdersEquity", "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest",
              "MinorityInterest", "RedeemableNoncontrollingInterestEquityCarryingAmount",
              "AdditionalPaidInCapitalCommonStock", *BOOK.PREFERRED_FACTS)


def indexed_rows(receipt, row_field, *, horizon=None):
    return {(group["decisionAt"], *SOURCE.key(row)): row
            for group in json.loads(SOURCE.archived(receipt["detail"]))
            if horizon is None or group["horizon"] == horizon
            for row in group[row_field]}


def run(html_dir, registered):
    dependencies = {}

    def receipt(name):
        value, dependencies[name] = SOURCE.receipt(name)
        return value

    freeze, observed, share_bridge, earnings = (receipt(name) for name in (FREEZE, OBSERVED, SHARES, BANK_EARNINGS))
    if (observed["freezeSha256"] != dependencies[FREEZE]
            or share_bridge["dependencySha256"]["originalFormation"] != dependencies[FREEZE]
            or share_bridge["dependencySha256"]["originalOutcomes"] != dependencies[OBSERVED]
            or earnings["dependencySha256"][SHARES] != dependencies[SHARES]):
        raise ValueError("The common-equity inputs do not belong to the same frozen cohorts")
    frozen = {"formation": indexed_rows(freeze, "rows"), "target": indexed_rows(observed, "cases", horizon=5)}
    earnings_rows = indexed_rows(earnings, "cases")
    used_sources = set()
    documents = {}

    @lru_cache(maxsize=10)
    def issuer(cik):
        ref = freeze["sources"][cik]["facts.json.gz"]
        body = json.loads(SOURCE.archived(ref))
        if int(body["cik"]) != int(cik):
            raise ValueError(f"Frozen company facts differ for CIK {cik}")
        return ref, body["facts"]["us-gaap"]

    @lru_cache(maxsize=None)
    def recover(accession, cik, url, period, form):
        ref, facts = issuer(cik)
        document = registered.get(accession)
        if document:
            if (document["cik"], document["source"], document["periodEnd"]) != (cik, url, period):
                raise ValueError(f"Original filing identity changed for {accession}")
            raw = SOURCE.archived(document["compressedSha256"])
            used_sources.add(accession)
            if not raw or SOURCE.digest(raw) != document["originalSha256"]:
                raise ValueError(f"Original filing body changed for {accession}")
        else:
            source = html_dir / (accession + ".gz")
            if not source.exists():
                return {"status": "original-filing-body-unavailable"}
            raw, checksum = SOURCE.stage_html(source)
            if not raw:
                return {"status": "original-filing-body-empty"}
            document = {"cik": cik, "source": url, "periodEnd": period, "compressedSha256": checksum,
                        "originalSha256": SOURCE.digest(raw)}
        documents[accession] = document
        exact = {tag: sorted(map(int, SOURCE.fact_values(
            facts, tag, "shares" if tag in ("PreferredStockSharesOutstanding", "PreferredStockSharesIssued") else "USD",
            accession, None, period))) for tag in BOOK_FACTS}
        result = BOOK.reconcile(TABLES, TANGIBLE.TANGIBLE, TANGIBLE.normalized_table, raw, period, exact, form == "10-K")
        return {**result, "companyFactsSha256": ref, "frozenInstantFacts": {tag: values for tag, values in exact.items() if values}}

    cohorts, detail = [], []
    for group in json.loads(SOURCE.archived(share_bridge["detail"])):
        counts = Counter()
        decision = group["decisionAt"]
        cases = []
        for pair in group["cases"]:
            identity = decision, *SOURCE.key(pair["formation"])
            amounts = {side: pair[side]["book"] for side in SIDES}
            share_count = {side: pair[side]["shares"] for side in SIDES}
            linked = pair["relationship"]["bothEndpointBankLinks"]
            old_earnings = earnings_rows.get(identity, {}).get("earnings", {})
            income = {side: old_earnings.get(side, pair[side]["earnings"]) for side in SIDES}
            had_book_shares = SOURCE.pair_has_capital(pair) and linked
            had_earnings = all(value is not None for value in income.values())
            proofs, active = {}, []
            if linked and all(value is not None and value > 0 for value in share_count.values()) and not had_book_shares:
                for side in SIDES:
                    if amounts[side] is not None:
                        continue
                    row = frozen[side].get(identity)
                    filing = row.get("filing" if side == "formation" else "target") if row else None
                    if not filing:
                        proofs[side] = {"status": "frozen-registered-endpoint-filing-unavailable"}
                        continue
                    if not SOURCE.safe_source(identity[1], filing) or not SOURCE.eligible(filing, decision, side):
                        raise ValueError(f"Registered filing unavailable on the frozen clock for {identity} {side}")
                    result = recover(filing["accession"], identity[1], filing["source"], filing["periodEnd"], filing["form"])
                    proofs[side] = {**result, "filing": filing}
                    if result["status"] == "reconciled":
                        amounts[side] = result["commonEquity"]
                        active.append(side)
            qualified = linked and all(value is not None and value > 0 for value in (*amounts.values(), *share_count.values()))
            counts["originalBookSharesAndBankLinks"] += had_book_shares
            counts["originalBookSharesEarningsAndBankLinks"] += had_book_shares and had_earnings
            counts["screenedHistories"] += bool(proofs)
            counts["recoveredEndpoints"] += len(active)
            counts["additionalBookSharesAndBankLinks"] += qualified and not had_book_shares
            counts["additionalWithEarlierTrailingEarnings"] += qualified and not had_book_shares and had_earnings
            if proofs:
                cases.append({"cik": identity[1], "key": identity[2], "ticker": pair["ticker"],
                              "commonBook": amounts, "fiscalShares": share_count, "earlierTrailingCommonEarnings": income,
                              "relationship": pair["relationship"], "newBothEndpointBookAndShares": qualified and not had_book_shares,
                              "proofs": proofs})
        dates = {field: group[field] for field in ("decisionAt", "formationPeriod", "targetPeriod")}
        cohorts.append({**dates, **{field: counts[field] for field in (
            "originalBookSharesAndBankLinks", "originalBookSharesEarningsAndBankLinks", "screenedHistories",
            "recoveredEndpoints", "additionalBookSharesAndBankLinks", "additionalWithEarlierTrailingEarnings")}})
        detail.append({**dates, "cases": cases})
    if used_sources != set(registered):
        raise ValueError("One or more registered filing bodies no longer belongs to the original cohort")
    return {"schemaVersion": 1, "mode": "original-bank-common-equity-supplement", "dependencySha256": dependencies,
            "policy": "Reconcile a dated consolidated balance sheet to the frozen exact asset total. Validate liabilities and "
                      "parent equity against available exact filed tags. Total every classified equity component, exclude the "
                      "reported noncontrolling interest, and accept positive preferred deductions only with a carrying-value "
                      "tag or a same-date issuer common equity or deduction bridge. Retain the frozen fiscal shares and earnings.",
            "sourceAccessionsRead": len(documents), "formations": cohorts,
            "recoveredEndpoints": sum(c["recoveredEndpoints"] for c in cohorts),
            "additionalBookSharesAndBankLinks": sum(c["additionalBookSharesAndBankLinks"] for c in cohorts),
            "additionalWithEarlierTrailingEarnings": sum(c["additionalWithEarlierTrailingEarnings"] for c in cohorts),
            "documents": SOURCE.store(documents), "detail": SOURCE.store(detail)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--html-dir", type=Path, default=Path(".valuation-backtest/bank-roster/common-equity-sources"))
    parser.add_argument("--source-receipt", type=Path, help="Reuse pinned SEC filing bodies")
    parser.add_argument("--output", type=Path, default=Path("research/valuation/bank-common-equity-supplement-receipt.json"))
    args = parser.parse_args()
    sources = json.loads(SOURCE.archived(json.loads(args.source_receipt.read_bytes())["documents"])) if args.source_receipt else {}
    report = run(args.html_dir, sources)
    args.output.write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps({key: report[key] for key in ("sourceAccessionsRead", "recoveredEndpoints",
                                                  "additionalBookSharesAndBankLinks", "additionalWithEarlierTrailingEarnings")}))
