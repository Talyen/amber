"""Review the original purchase and scope notes for the remaining book-capital histories."""

import argparse
from collections import Counter
from datetime import datetime
from decimal import Decimal
import json
from pathlib import Path
import re
import runpy


COVERAGE = runpy.run_path(str(Path(__file__).with_name("valuation-research-operating-cash-coverage.py")))
SCOPE = runpy.run_path(str(Path(__file__).with_name("valuation-research-operating-cash-scope-notes.py")))
STATEMENTS = COVERAGE["STATEMENTS"]
AMOUNT = r"\$([\d,.]+) million"
ORIGINAL_COVERAGE = "operating-cash-layout-matched-receipt"
EXPANDED_CASH = COVERAGE["EXPANDED_CASH"]
AUTOZONE, MCDONALDS, WEST, LAMB = "0000866787", "0000063908", "0000105770", "0001679273"
AUTOZONE_2013, MCDONALDS_2013 = "0001193125-13-413428", "0000063908-14-000019"
WEST_2019, WEST_2020, LAMB_2019 = "0000105770-20-000015", "0000105770-21-000008", "0001558370-19-006311"


def disclosed(text, pattern):
    match = re.search(pattern, text, re.I)
    if not match:
        raise ValueError(f"An original purchase or scope disclosure is missing: {pattern}")
    return match


def amounts(match):
    return [int(Decimal(value.replace(",", "")) * 1_000_000) for value in match.groups()]


def line(statement, label, section):
    [record] = [row for row in statement[section] if row["label"].lower() == label.lower()]
    return record["amountUsd"]


def autozone(text, statements):
    initial, holdback = amounts(disclosed(text, r"initial cash payment of " + AMOUNT + r".{0,350}?"
                                         r"paid the holdback payment for working capital true-ups of " + AMOUNT))
    contingent, = amounts(disclosed(text, r"fair value of the contingent consideration as of the acquisition date was " + AMOUNT))
    cash = statements["2013-08-31"]["acquisitionCashPaidUsd"]
    if abs(cash - initial - holdback) > 50_000 or cash != -line(statements["2013-08-31"], "Acquisition of business", "rows"):
        raise ValueError("AutoZone acquisition note does not reconcile to the original cash statement at displayed precision")
    disclosed(text, r"Pro forma results of operations related to the acquisition of AutoAnything are not presented")
    return {"cashPaidUsd": cash, "roundedInitialCashAndHoldbackUsd": initial + holdback,
            "cashMinusRoundedNoteUsd": cash - initial - holdback, "initialFairValueOfContingentConsiderationUsd": contingent,
            "cashAndContingentConsiderationUsd": cash + contingent, "workingCapitalIssue": "Unsplit other operating capital"}


def mcdonalds(text, statements):
    disclosed(text, r"transactions with franchisees were not material either individually or in the aggregate")
    disclosed(text, r"sales of restaurant businesses are recorded in operating income because these transactions are a recurring part")
    return {"dealsRecurring": True, "periods": [{"periodEnd": end, "restaurantPurchaseCashUsd": row["acquisitionCashPaidUsd"],
             "businessAndPropertySaleCashUsd": row["mixedBusinessAndPropertyProceedsUsd"],
             "unresolvedWorkingCapitalRows": [part["label"] for part in row["unclassifiedOperatingRows"]]}
            for end, row in sorted(statements.items())]}


def west(text, later, statements, terminal):
    purchase, = amounts(disclosed(text, r"acquired the business of our distributor in South Korea for " + AMOUNT))
    allocation = amounts(disclosed(text, r"we recorded inventories, property, plant and equipment, goodwill and a customer "
                                   r"relationships intangible asset of " + AMOUNT + r", " + AMOUNT + r", " + AMOUNT
                                   + r" and " + AMOUNT + r", respectively"))
    stake_cash, treasury = amounts(disclosed(text, r"increased our ownership interest from 25% to 49% in Daikyo in exchange for "
                                             + AMOUNT + " in cash and " + AMOUNT + " in shares of our treasury stock"))
    recast = disclosed(text, r"As of (April 1, 2017), our consolidated financial statements exclude the results of our Venezuelan subsidiary")
    equity_pattern = r"are accounted for under the equity method was " + AMOUNT + " and " + AMOUNT
    latest, comparable = amounts(disclosed(later, equity_pattern))
    earlier_comparable, opening = amounts(disclosed(text, equity_pattern))
    summary = statements["2019-12-31"]
    if (sum(allocation) != purchase or summary["acquisitionCashPaidUsd"] != purchase
            or -line(summary, "Purchase of investment in affiliated companies", "rows") != stake_cash
            or comparable != earlier_comparable or terminal["2020-12-31"]["acquisitionCashPaidUsd"] != 0):
        raise ValueError("West's owned-assets cash and affiliate investment note do not reconcile")
    predecessor = statements["2017-12-31"]
    return {"changedScopeOn": parse_date(recast[1]), "cashDeconsolidatedUsd": -line(predecessor,
                "Cash related to deconsolidated Venezuelan subsidiary", "rows"),
            "deconsolidationNoncashAdjustmentUsd": line(predecessor, "Venezuela deconsolidation", "cashRows"),
            "koreanDistributorCashUsd": purchase, "koreanDistributorAssetAllocationUsd": dict(zip(
                ("inventory", "plantAndEquipment", "goodwill", "customerIntangible"), allocation)),
            "daikyoEquityMethodCashUsd": stake_cash, "daikyoTreasuryStockConsiderationUsd": treasury,
            "equityMethodAffiliateBalancesUsd": {"2018-12-31": opening, "2019-12-31": comparable, "2020-12-31": latest},
            "workingCapitalIssue": "Other assets and liabilities are reported together"}


def lamb(text, statements):
    separation = disclosed(text, r"On (November 9, 2016), Lamb Weston separated from Conagra")
    allocated, = amounts(disclosed(text, r"allocations based upon these metrics resulted in " + AMOUNT
                                    + r" of selling, general and administrative costs allocated to Lamb Weston in fiscal 2017"))
    issued, directly_distributed, received = amounts(disclosed(
        text, r"we issued " + AMOUNT + r" of debt in connection with the Separation, of which " + AMOUNT
        + r" of proceeds were distributed directly to Conagra.{0,200}?received " + AMOUNT + " of cash proceeds"))
    cash_buy, = amounts(disclosed(text, r"acquired a frozen potato processor in Australia for " + AMOUNT + ", net of cash acquired"))
    [noncontrolling] = disclosed(text, r"Acquisition of noncontrolling interest \(([\d.]+)\) — —").groups()
    if issued != received + directly_distributed or cash_buy != statements["2019-05-26"]["acquisitionCashPaidUsd"]:
        raise ValueError("Lamb Weston separation financing and subsequent purchase do not reconcile")
    return {"changedScopeOn": parse_date(separation[1]), "parentAllocatedSgaInFiscal2017Usd": allocated,
            "separationDebtUsd": issued, "paidDirectToFormerParentUsd": directly_distributed, "cashDebtProceedsUsd": received,
            "australianProcessorCashPaidUsd": cash_buy, "noncontrollingInterestFinancingCashUsd": COVERAGE["CASH"]["usd"](noncontrolling)}


def parse_date(value):
    return datetime.strptime(value, "%B %d, %Y").date().isoformat()


def replay():
    cash, cash_sha = STATEMENTS["load_receipt"](EXPANDED_CASH)
    coverage, coverage_sha = STATEMENTS["load_receipt"](ORIGINAL_COVERAGE)
    if coverage["dependencySha256"][EXPANDED_CASH] != cash_sha:
        raise ValueError("The pending book histories use a different cash-statement pass")
    details = STATEMENTS["read_archive"](cash["detail"])
    cohorts, docs, dependencies = COVERAGE["CASH"]["inputs"]()
    names = (AUTOZONE_2013, MCDONALDS_2013, WEST_2019, WEST_2020, LAMB_2019)
    sources = {}
    for access in names:
        doc, _, text, rows = SCOPE["original"](access, docs, details["statements"])
        sources[access] = (doc, re.sub(r"\s+", " ", text), rows)
    _, original, west_statements = sources[WEST_2019]
    _, later, west_terminal = sources[WEST_2020]
    reports = {
        AUTOZONE: autozone(*sources[AUTOZONE_2013][1:]),
        MCDONALDS: mcdonalds(*sources[MCDONALDS_2013][1:]),
        WEST: west(original, later, west_statements, west_terminal),
        LAMB: lamb(*sources[LAMB_2019][1:]),
    }
    primary = {AUTOZONE: AUTOZONE_2013, MCDONALDS: MCDONALDS_2013, WEST: WEST_2019, LAMB: LAMB_2019}
    annuals = {item["summary"]["decisionAt"][:10]: {row["issuerId"]: row["reviews"] for row in item["rows"]}
               for item in cohorts[COVERAGE["CASH"]["INPUT"]]}
    counts, result = Counter(), []
    for cohort in STATEMENTS["read_archive"](coverage["detail"]):
        date = cohort["formation"]
        for row in cohort["histories"]:
            if not row["bookRouteAfterOriginalScopeNotes"]:
                continue
            issuer = row["cik"]
            src = sources[primary[issuer]][0]
            cutoffs = [key for key in details["formationHistories"] if key.startswith(date)]
            [cutoff] = cutoffs
            if COVERAGE["CASH"]["ARCHIVE"]["time"](src["catalogAcceptedAt"]) >= COVERAGE["CASH"]["ARCHIVE"]["time"](cutoff):
                raise ValueError("The original scope note was unavailable at the archived decision")
            [first, _, last] = annuals[date][issuer]
            changed = reports[issuer].get("changedScopeOn")
            crosses = changed is not None and first["start"] < changed <= last["periodEnd"]
            book_adjustment = None
            if issuer == WEST and not crosses:
                doc = sources[WEST_2020][0]
                if COVERAGE["CASH"]["ARCHIVE"]["time"](doc["catalogAcceptedAt"]) >= COVERAGE["CASH"]["ARCHIVE"]["time"](cutoff):
                    raise ValueError("The West terminal affiliate disclosure was unavailable at formation")
                affiliate = reports[issuer]["equityMethodAffiliateBalancesUsd"]
                delta = round((last["bookCapital"] - first["bookCapital"]) * 1_000_000)
                removed = affiliate[last["periodEnd"]] - affiliate[first["periodEnd"]]
                book_adjustment = {"opening": first["periodEnd"], "ending": last["periodEnd"],
                                   "originalBookCapitalChangeUsd": delta, "equityMethodCarryingChangeUsd": removed,
                                   "differenceUsd": delta - removed,
                                   "exceedsOnePercentOfOpeningSales": delta - removed > first["revenue"] * 10_000}
            counts["candidateHistoriesReviewed"] += 1
            counts["newScopeWithholdings"] += crosses
            counts["remainingWorkingCapitalHistories"] += not crosses
            result.append({"formation": date, "cik": issuer, "periods": [first["start"], last["periodEnd"]],
                           "scopeChangeWithinHistory": crosses, "bookSensitivityExcludingEquityMethodAssets": book_adjustment})
    if {row["cik"] for row in result} != set(reports) or counts["candidateHistoriesReviewed"] != 12:
        raise ValueError("The original notes no longer cover all of the recovered book histories")
    return {"schemaVersion": 1, "mode": "original-scope-review-of-recovered-book-capital-histories",
            "dependencySha256": {**dependencies, EXPANDED_CASH: cash_sha, ORIGINAL_COVERAGE: coverage_sha},
            "sources": {access: {key: values[0][key] for key in ("cik", "source", "catalogAcceptedAt", "htmlSha256")}
                        for access, values in sources.items()},
            "cases": reports, "histories": result, "counts": dict(counts)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    with parser.parse_args().output.open("x") as destination:
        destination.write(json.dumps(replay(), indent=2) + "\n")
