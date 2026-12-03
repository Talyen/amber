"""Join original cash evidence to the existing matched development population."""

import argparse
from collections import Counter
from decimal import Decimal
import json
from pathlib import Path
import runpy


CASH = runpy.run_path(str(Path(__file__).with_name("valuation-research-operating-cash-originals.py")))
STATEMENTS = CASH["STATEMENTS"]
FORMATION = "reinvestment-readiness-freeze"
MATCHED = "reinvestment-readiness-receipt"
ORIGINAL_CASH = "operating-cash-components-receipt"
EXPANDED_CASH = "operating-cash-layout-receipt"
SCOPE_NOTES = "operating-cash-scope-notes-receipt"
FLOOR = 30


def replay(expanded=False):
    hashes = {}

    def load(name):
        receipt, hashes[name] = STATEMENTS["load_receipt"](name)
        return receipt, STATEMENTS["read_archive"](receipt["detail"])

    formation_receipt, frozen = load(FORMATION)
    matched_receipt, matched = load(MATCHED)
    originals, extracted = load(EXPANDED_CASH if expanded else ORIGINAL_CASH)
    if expanded:
        _, hashes[ORIGINAL_CASH] = STATEMENTS["load_receipt"](ORIGINAL_CASH)
        if originals["earlierComponentsSha256"] != hashes[ORIGINAL_CASH]:
            raise ValueError("The recovered cash layouts do not match the original cash evidence")
    notes, hashes[SCOPE_NOTES] = STATEMENTS["load_receipt"](SCOPE_NOTES)
    _, inputs = load(CASH["INPUT"])
    if (matched_receipt["formationLedgerSha256"] != hashes[FORMATION]
            or any(formation_receipt["sourceSha256"][name + ".json"] != originals["dependencySha256"][name]
                   for name in (CASH["INPUT"], CASH["FLATTENED"], CASH["SCOPE"]))):
        raise ValueError("Original cash evidence and matched development roster use different formation sources")
    if len(frozen) != len(matched) or set(extracted["formationHistories"]) != {row["decisionAt"] for row in frozen}:
        raise ValueError("The matched cash review must use every frozen formation")
    if (notes["dependencySha256"][ORIGINAL_CASH] != hashes[ORIGINAL_CASH]
            or hashes[CASH["INPUT"]] != originals["dependencySha256"][CASH["INPUT"]]):
        raise ValueError("The original scope follow-up does not match its formation and cash evidence")
    known_notes = {note["cik"]: note for note in notes["cases"]}
    inputs_by_date = {row["summary"]["decisionAt"]: {item["issuerId"]: item for item in row["rows"]} for row in inputs}
    cohorts = []
    for formation, outcomes in zip(frozen, matched):
        date, cutoff = formation["formation"], formation["decisionAt"]
        if outcomes["formation"] != date or outcomes["floor"] != FLOOR:
            raise ValueError("A matched cash cohort changed date or issuer floor")
        prior = {row["issuerId"]: row for row in formation["cases"]}
        updated = {row["cik"]: row for row in extracted["formationHistories"][cutoff]}
        rows, counts = [], Counter()
        for row in outcomes["details"]:
            cik = row["issuerId"]
            if CASH["ARCHIVE"]["time"](row["targetAcceptedAt"]) <= CASH["ARCHIVE"]["time"](cutoff):
                raise ValueError("A matched cash outcome predates its formation")
            earlier = prior[cik]
            original = updated.get(cik)
            if original is None:
                if earlier["evidence"]["annualCore"]:
                    raise ValueError("A coherent operating issuer is missing from the new original cash review")
                continue
            periods = [extracted["statements"][access][end] for access, end in original["periods"]]
            capex_and_depreciation = (earlier["evidence"]["depreciation"] and original["investingSubtotalEveryYear"]
                                       and all(item.get("ordinaryCapexMatchesFrozen", False) for item in periods))
            no_known_event = earlier["evidence"]["catalogSegments"] and not (
                earlier["evidence"]["reportingReview"] or earlier["evidence"]["detectedBusinessEvent"] or original["knownScopeOrReportingFlag"])
            followup = known_notes.get(cik)
            supplemental_scope = None
            if followup and CASH["ARCHIVE"]["time"](followup["acceptedAt"]) < CASH["ARCHIVE"]["time"](cutoff):
                annuals = inputs_by_date[cutoff][cik]["reviews"]
                if followup["kind"] == "debt-inclusive-acquisition-scope":
                    relevant = next((period for period in annuals
                                     if period["start"] <= followup["completedOn"] <= period["periodEnd"]), None)
                    if relevant and relevant["revenue"] > 0:
                        sales = Decimal(CASH["usd"](relevant["revenue"]))
                        ratio = Decimal(followup["cashAndAssumedDebtAtAcquisitionUsd"]) / sales
                        if ratio >= Decimal("0.05"):
                            supplemental_scope = {"reason": followup["kind"], "accession": followup["accession"],
                                                  "debtInclusivePercentOfSales": str((ratio * 100).quantize(Decimal("0.01")))}
                elif annuals[0]["start"] < followup["effectiveOn"] <= annuals[-1]["periodEnd"]:
                    supplemental_scope = {"reason": followup["kind"], "accession": followup["accession"],
                                          "effectiveOn": followup["effectiveOn"]}
            has_acquisition = original["filedAcquisitionCashEveryYear"]
            eligible_book = earlier["evidence"]["usableBookChange"]
            working = original["splitWorkingCapitalEveryYear"]
            original_book = bool(capex_and_depreciation and no_known_event and has_acquisition and eligible_book)
            resolved_book = original_book and supplemental_scope is None
            support = resolved_book and working
            values = {"matchedWithCoreAnnuals": True, "originalThreeYearOperatingCash": original["originalCashTotalsEveryYear"],
                      "originalThreeYearAcquisitionCash": has_acquisition,
                      "originalThreeYearWorkingCapital": working,
                      "acquisitionAndFixedInvestmentWithNoKnownScopeFlags": bool(capex_and_depreciation and has_acquisition and no_known_event),
                      "bookRouteBeforeWorkingCapital": original_book,
                      "bookRouteAfterOriginalScopeNotes": resolved_book,
                      "remainingScopeFlagFromOriginalNotes": supplemental_scope is not None,
                      "fullySupportedOriginalCashAndBookInputs": support}
            counts.update(values)
            rows.append({"cik": cik, "targetAcceptedAt": row["targetAcceptedAt"],
                         "supplementalScope": supplemental_scope, **values})
        counts["baselineMatchedWithinProposedCohort"] = len(outcomes["details"])
        if len(rows) != counts["matchedWithCoreAnnuals"] or len(outcomes["details"]) != outcomes["withinProposedInputCohort"]:
            raise ValueError("The replay lost a matched operating history")
        cohorts.append({"formation": date, "counts": dict(counts), "histories": rows})
    gates = {"minimumEligibleIssuers": min(row["counts"]["fullySupportedOriginalCashAndBookInputs"] for row in cohorts),
             "eachFormationReachesThirty": all(row["counts"]["fullySupportedOriginalCashAndBookInputs"] >= FLOOR for row in cohorts)}
    return {"schemaVersion": 1, "mode": "matched-original-operating-cash-and-book-coverage",
            "dependencySha256": hashes,
            "policy": "Read outcome availability and acceptance dates from the existing development coverage. "
                      "Keep the original formation decisions and the preregistered 30-issuer floor. "
                      "Apply acquisition scope and reporting changes established by original filing notes before formation. "
                      "Require split working capital, ordinary capex, D&A, filed acquisition cash and the "
                      "existing book and scope checks before counting a supported history.",
            "formations": [{key: row[key] for key in ("formation", "counts")} for row in cohorts],
            "detail": STATEMENTS["archive_json"](cohorts), "gates": gates}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--expanded-layouts", action="store_true")
    args = parser.parse_args()
    result = replay(args.expanded_layouts)
    with args.output.open("x") as handle:
        json.dump(result, handle, indent=2)
        handle.write("\n")
