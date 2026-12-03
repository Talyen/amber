"""Verify the retained Glacier Bancorp regulatory capital evidence."""

import argparse
from collections import Counter
import importlib.util
import json
from pathlib import Path
import re


SPEC = importlib.util.spec_from_file_location("bank_parent_stress", Path(__file__).with_name(
    "valuation-research-bank-parent-stress.py"))
STRESS = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(STRESS)
PARENT, SOURCE = STRESS.PARENT, STRESS.SOURCE
FILING_SCOPE_PARENT = "bank-filing-scope-parent-receipt"
RECOVERED_STRESS = "bank-recovered-parent-stress-receipt"


def replay():
    hashes = {}

    def receipt(name):
        value, hashes[name] = SOURCE.receipt(name)
        return value

    recovered = receipt(STRESS.RECOVERED_CAPITAL)
    recovered_stress = receipt(RECOVERED_STRESS)
    original = receipt(STRESS.CAPITAL)
    filing_scope = receipt(FILING_SCOPE_PARENT)
    if recovered_stress["dependencySha256"][STRESS.RECOVERED_CAPITAL] != hashes[STRESS.RECOVERED_CAPITAL]:
        raise ValueError("Frozen parent capital and stress reports disagree")
    recovered_endpoints = json.loads(SOURCE.archived(recovered["detail"]))
    original_endpoints = json.loads(SOURCE.archived(original["detail"]))
    exposures = {(row["decisionAt"], row["cik"], row["sleeve"]): row
                 for row in json.loads(SOURCE.archived(recovered_stress["detail"]))}
    output = []
    for row in recovered_endpoints:
        filing = row["originalSec"]
        if filing["ratioPct"] is not None or row["frY9cArchive"] is not None:
            continue
        if row["ticker"] != "GBCI" or row["sleeve"] != "target":
            raise ValueError("Unregistered parent capital gap in the recovered cohort")
        exposure = exposures[row["decisionAt"], row["cik"], row["sleeve"]]
        if exposure["filing"] != filing["filing"] or filing["filing"]["periodEnd"] != row["period"]:
            raise ValueError("Capital and exposure review must use the same original endpoint")
        raw = SOURCE.archived(filing["compressedSha256"])
        if SOURCE.digest(raw) != filing["originalSha256"]:
            raise ValueError("The original holding-company disclosure has changed")
        text = re.sub(r"\s+", " ", " ".join(SOURCE.NOTES.visible_blocks(raw)).replace("\u200b", ""))
        fields = {field: row[field] for field in ("decisionAt", "cik", "ticker", "rssd", "sleeve", "period", "regime")}
        capital, stress = None, None
        if filing["filing"]["form"] == "10-K":
            capital = PARENT.filing_capital(row["ticker"], row["period"], text)
            stress = STRESS.sensitivities(capital, row["regime"], exposure["loans"]["loansBeforeAllowanceUsdThousands"])
        elif filing["filing"]["form"] != "10-Q" or not re.search(
                r"The following table illustrates the Bank[’']s regulatory capital ratios", text, re.I):
            raise ValueError("The interim filing's bank-only disclosure has changed")
        output.append({**fields, "originalFiling": filing["filing"], "originalSha256": filing["originalSha256"],
                       "compressedSha256": filing["compressedSha256"], "originalParentCapital": capital,
                       "consolidatedPortfolioLoansUsdThousands": exposure["loans"]["loansBeforeAllowanceUsdThousands"],
                       "sensitivity": stress,
                       "status": "original-parent-annual-table" if capital else "original-interim-discloses-charter-ratios"})
    counts = Counter()
    counts["targetGapsReviewed"] = len(output)
    counts["targetRatiosRecovered"] = sum(row["originalParentCapital"] is not None for row in output)
    counts["targetSensitivitiesRecovered"] = sum(row["sensitivity"] is not None for row in output)
    counts["totalEndpointsAcrossCohorts"] = (len(original_endpoints) + len(recovered_endpoints)
                                            + filing_scope["counts"]["endpointsReviewed"])
    counts["totalEndpointsWithOriginalParentRatios"] = (
        original["counts"]["endpointDisclosures"] + recovered["counts"]["endpointDisclosures"]
        + filing_scope["counts"]["originalFiledRatios"] + counts["targetRatiosRecovered"])
    counts["totalEndpointsWithParentRatiosFromFilingOrArchive"] = sum(
        row["originalSec"]["ratioPct"] is not None or row["frY9cArchive"] is not None for row in original_endpoints
    ) + recovered["counts"]["parentRatiosAvailableFromFilingOrArchive"] + filing_scope["counts"][
        "parentRatiosAvailableFromOriginalOrArchive"] + counts["targetRatiosRecovered"]
    return {"schemaVersion": 1, "mode": "bank-consolidated-parent-capital-supplement",
            "dependencySha256": hashes, "counts": dict(counts),
            "policy": "Read the original consolidated annual capital table. Bound the shared risk-weighted assets "
                      "using the disclosed capital requirements and actual ratios. Use the original consolidated "
                      "portfolio exposure for the loss sensitivity. Keep charter-only interim ratios separate.",
            "detail": SOURCE.store(output)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=Path("research/valuation/bank-parent-capital-supplement-receipt.json"))
    args = parser.parse_args()
    result = replay()
    args.output.write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps(result["counts"], indent=2))
