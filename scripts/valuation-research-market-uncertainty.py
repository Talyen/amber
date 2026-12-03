"""Measure how much payoff uncertainty the frozen June 2020 pilot can tolerate."""

import json
import math
import runpy
from datetime import datetime
from pathlib import Path


DELIVERY_PATH = Path(__file__).with_name("valuation-research-market-delivery.py")
DELIVERY = runpy.run_path(str(DELIVERY_PATH))
PILOT = DELIVERY["PILOT"]
CONTROL = "eligible-equal-weight"


def recovery_widths(lower, upper, largest_first, annual):
    """Evaluate exact recoveries at either endpoint of their original intervals."""
    removed = 0
    widths = []
    for count in range(len(largest_first) + 1):
        widths.append({
            "resolvedIntervals": count,
            "terminalWidthRemoved": removed,
            "bestAnnualizedWidthPctPoints": max(0, annual(upper) - annual(lower + removed)),
            "worstAnnualizedWidthPctPoints": max(0, annual(upper - removed) - annual(lower)),
        })
        if count < len(largest_first):
            removed += largest_first[count]
    return widths


def screen():
    manifest_sha, registration_sha, reference_sha, faces, registration, raw, margin = DELIVERY["reference_inputs"]()
    evidence = {row["securityId"]: row for row in json.loads(raw)["rows"]}
    score = DELIVERY["score"](raw)
    scored = {row["securityId"]: row["fromExecution"] for row in score["rows"]}
    rehearsal_bytes = (PILOT / "market-delivery-rehearsal.json").read_bytes()
    rehearsal = json.loads(rehearsal_bytes)
    ranking_bytes = (PILOT / "alphabet-classes-ranking-receipt.json").read_bytes()
    ranking = json.loads(ranking_bytes)
    checksum = DELIVERY["checksum"]
    if (rehearsal["outcomeEvidenceSha256"] != checksum(raw) or rehearsal["publicReferenceReceiptSha256"] != reference_sha
            or rehearsal["qualificationRegistrationSha256"] != registration_sha or ranking["boundsReceiptSha256"] != reference_sha
            or score["decisionManifestSha256"] != manifest_sha or ranking["decisionManifestSha256"] != manifest_sha):
        raise ValueError("The score, ranking receipt and qualification must use the same frozen pilot evidence.")

    elapsed = [datetime.fromisoformat(score[field].replace("Z", "+00:00"))
               for field in ("scheduledEntryAt", "portfolioExitAt")]
    years = (elapsed[1] - elapsed[0]).total_seconds() / (365.2425 * 86400)
    if years <= 1:
        raise ValueError("The annualized range calculation requires a multi-year holding window.")

    def annual(wealth):
        return 100 * (wealth ** (1 / years) - 1)

    control = score["strategies"][CONTROL]
    bounds = control["documentedNetGrowthBounds"]
    lower, upper = bounds["lowerNetGrowth"], bounds["upperNetGrowth"]
    intervals = []
    for order in control["intended"]:
        security = order["securityId"]
        if scored[security]["status"] != "unresolved":
            continue
        interval = evidence[security]["documentedBounds"]
        width = order["weight"] * (interval["upperNetGrowth"] - interval["lowerNetGrowth"])
        intervals.append({
            "securityId": security, "tickerAtFormation": faces[security]["ticker"],
            "intendedWeight": order["weight"], "terminalWidthContribution": width,
        })
    intervals.sort(key=lambda row: (-row["terminalWidthContribution"], row["securityId"]))
    contributions = [row["terminalWidthContribution"] for row in intervals]
    if (not math.isclose(sum(contributions), upper - lower, abs_tol=1e-12)
            or not math.isclose(sum(row["intendedWeight"] for row in intervals), control["unresolvedWeight"], abs_tol=1e-12)):
        raise ValueError("The individual unresolved payoffs do not reproduce the frozen control interval.")
    widths = recovery_widths(lower, upper, contributions, annual)
    if not math.isclose(widths[0]["worstAnnualizedWidthPctPoints"],
                        rehearsal["portfolios"][CONTROL]["documentedAnnualizedWidthPctPoints"], abs_tol=1e-12):
        raise ValueError("The annualized interval differs from the qualification rehearsal.")
    optimistic = next(row["resolvedIntervals"] for row in widths if row["bestAnnualizedWidthPctPoints"] < margin)
    guaranteed = next(row["resolvedIntervals"] for row in widths if row["worstAnnualizedWidthPctPoints"] < margin)

    cash_case = next(case["securityIds"] for case in registration["cases"] if case["key"] == "cash-merger")
    cash_width = sum(row["terminalWidthContribution"] for row in intervals if row["securityId"] in cash_case)
    cash_only = recovery_widths(lower, upper, [cash_width], annual)[1]
    normalized = {
        pair["strategy"]: {"lower": -pair["annualizedPctPoints"]["upper"], "upper": -pair["annualizedPctPoints"]["lower"]}
        for pair in ranking["neutralWeighting"]["sector"]["paired"]
        if pair["reference"] == "normalized-cash-yield"
    }
    if normalized.keys() != {"incumbent-fair-value-gap", "incumbent-shareholder-return"}:
        raise ValueError("The sector-neutral ranking receipt lacks a frozen incumbent comparison.")
    return {
        "schemaVersion": 1,
        "mode": "development-pilot-recovery-sensitivity",
        "sources": {
            "decisionManifest": manifest_sha, "registration": registration_sha, "outcomeReceipt": reference_sha,
            "qualificationRehearsal": checksum(rehearsal_bytes), "rankingReceipt": checksum(ranking_bytes),
            "runner": checksum(Path(__file__).read_bytes()), "deliveryAudit": checksum(DELIVERY_PATH.read_bytes()),
        },
        "materialAnnualizedDifferencePctPoints": margin,
        "eligibleEqualWeight": {
            "holdings": len(control["intended"]), "unresolvedWeight": control["unresolvedWeight"],
            "annualizedBoundsPct": {"lower": annual(lower), "upper": annual(upper)},
            "boundedPositionsByContribution": intervals,
            "largestIntervalsResolvedExactly": widths,
            "minimumExactRecoveriesPossibleToMeetWidth": optimistic,
            "minimumLargestExactRecoveriesGuaranteedToMeetWidth": guaranteed,
            "registeredCashCaseResolvedAlone": cash_only,
        },
        "sectorNeutralNormalizedMinusIncumbentsAnnualizedPctPoints": normalized,
        "bothSectorNeutralAdvantagesBelowMaterialityWithinFrozenBounds": all(
            row["upper"] < margin for row in normalized.values()
        ),
    }


if __name__ == "__main__":
    print(json.dumps(screen(), indent=2))
