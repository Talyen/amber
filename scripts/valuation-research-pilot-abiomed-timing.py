"""Apply Abiomed's cash-horizon terms and replay two documented account dates."""

import argparse
from decimal import Decimal
import json
from math import inf, nextafter
from pathlib import Path
import runpy
import subprocess

BASE = runpy.run_path(Path(__file__).with_name("valuation-research-pilot-final-control-wealth.py"))
PILOT, SHARED, ORDINARY, archive, checked, checksum, read_archive = (
    BASE[k] for k in ("PILOT", "SHARED", "ORDINARY", "archive", "checked", "checksum", "read_archive")
)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sources", "evidence", "receipt"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.evidence.exists() or args.receipt.exists():
        parser.error("Provide fresh evidence and receipt paths")
    registered = (PILOT / "abiomed-timing-registration.json").read_bytes()
    plan = json.loads(registered)
    prior = json.loads(checked(PILOT / "final-control-wealth-receipt.json", plan["priorReceiptSha256"]))
    earlier = json.loads(checked(PILOT / "delisted-cash-wealth-receipt.json", plan["earlierReceiptSha256"]))
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", plan["decisionManifestSha256"]))
    evidence = read_archive(prior["archives"]["evidence"])
    previous = read_archive(prior["archives"]["score"])
    if plan["schemaVersion"] != 1 or evidence["decisionManifestSha256"] != plan["decisionManifestSha256"]:
        raise ValueError("Abiomed cash evidence belongs to another decision")
    freeze = json.loads(checked(PILOT / "registration.json", manifest["registrationSha256"]))
    policy = json.loads(checked(PILOT / "policy.json", manifest["policySha256"]))
    raw, refs = SHARED["original_bytes"](args.sources, plan["sources"])
    spec = plan["position"]
    sid = spec["securityId"]
    row, = [r for r in evidence["rows"] if r["securityId"] == sid]
    old = earlier["positions"]["ABMD"]
    if (sid != old["securityId"] or row["documentedBounds"] != old["bounds"]
            or row["reason"] != "cash-and-contingent-right-receipts-unresolved"):
        raise ValueError("The frozen Abiomed coverage and bounds differ")
    for proof in spec["proofs"]:
        ORDINARY["verify_terms"](raw, proof)
    start, forecast, end = (freeze[k][:10] for k in ("scheduledEntryAt", "forecastExitAt", "portfolioExitAt"))
    if not start < old["transactionDate"] < forecast <= end < spec["salesMilestoneNotBefore"]:
        raise ValueError("The sales CVR must first become payable after both pilot horizons")
    buyer_cash = Decimal(old["cashPerShare"])
    full_cvr = Decimal(old["contingentRightCap"])
    sales_cvr = Decimal(spec["salesMilestoneAmount"])
    unsettled_cvr = sum((Decimal(amount) for amount in spec["otherMilestoneAmounts"]), Decimal(0))
    if sales_cvr <= 0 or unsettled_cvr <= 0 or sales_cvr + unsettled_cvr != full_cvr:
        raise ValueError("The documented Abiomed milestones do not reconcile to the original cap")
    entry = row["fromExecution"]["entry"]
    exit_action, = row["fromExecution"]["actions"]
    if (entry["session"], exit_action["session"], exit_action["type"], Decimal(str(exit_action["cash"]["dollarsPerOld"]))) != (
            start, old["transactionDate"], "exit", buyer_cash) or exit_action["cash"].get("receivedDate"):
        raise ValueError("Unexpected Abiomed execution path")
    costs = {name: Decimal(policy["wealth"][name]) / 10000 for name in ("entryBps", "exitBps", "reinvestmentBps")}
    benchmark = evidence["cashReinvestmentBenchmark"]
    levels = {mark["session"]: Decimal(str(mark["close"])) for mark in benchmark["levels"]}
    sessions = [day for day in sorted(levels) if old["transactionDate"] < day <= end]
    if (benchmark["id"], len(levels), min(levels), max(levels), len(sessions)) != ("SPY", 1256, start, end, old["benchmarkSessions"]):
        raise ValueError("The frozen daily benchmark coverage differs")
    if abs(levels[end] - Decimal(str(previous["strategies"]["eligible-equal-weight"]["benchmarkGrowth"]))) > Decimal("1e-12"):
        raise ValueError("The daily benchmark does not reproduce the original execution benchmark")
    units = Decimal(1) / (Decimal(str(entry["close"])) * (1 + costs["entryBps"]))
    sale_factor = (1 - costs["exitBps"]) / (1 + costs["reinvestmentBps"])
    max_reinvestment = max(Decimal(1), max(levels[end] / levels[day] * sale_factor for day in sessions))
    original_upper = nextafter(float((buyer_cash + full_cvr) * units * max_reinvestment), inf)
    if abs(original_upper - old["bounds"]["upperNetGrowth"]) > 1e-13:
        raise ValueError("The original Abiomed bound did not reproduce")
    new_upper = nextafter(float((buyer_cash + unsettled_cvr) * units * max_reinvestment), inf)
    if not old["bounds"]["lowerNetGrowth"] < new_upper < original_upper:
        raise ValueError("The verified sales milestone did not tighten the original cash bounds")
    bounds = {**old["bounds"], "upperNetGrowth": new_upper,
              "source": plan["sources"][spec["milestoneSource"]]["source"]}
    row["documentedBounds"] = bounds

    dates = {}
    for cohort, account in spec["retirementPlanCredits"].items():
        receipt_day = account["cashCredit"]
        ORDINARY["verify_terms"](raw, account)
        if not old["transactionDate"] < receipt_day < forecast:
            raise ValueError("The account date is outside the documented cash window")
        next_close = next(day for day in sessions if day > receipt_day)
        dates[cohort] = {"cashCredit": receipt_day, "reinvestmentSession": next_close,
                         "executionNetGrowthOnUpfrontCashOnly": float(units * buyer_cash * levels[end] / levels[next_close] * sale_factor),
                         "decisionGrossGrowthOnUpfrontCashOnly": float(
                             buyer_cash / Decimal(str(row["fromDecision"]["entry"]["close"])) * levels[forecast] / levels[next_close])}

    provenance = {"registrationSha256": checksum(registered), "priorEvidenceSha256": prior["archives"]["evidence"]["rawSha256"]}
    evidence["abiomedCashTimingSupplement"] = provenance
    encoded = (json.dumps(evidence, separators=(",", ":")) + "\n").encode()
    with args.evidence.open("xb") as output:
        output.write(encoded)
    script = """
      import { scoreFrozenPilot } from "./scripts/valuation-research-outcomes.ts";
      const [pilot, evidence] = process.argv.slice(1);
      process.stdout.write(JSON.stringify(scoreFrozenPilot(pilot + "/decision-v2",
        pilot + "/registration.json", pilot + "/policy.json", evidence)));
    """
    score = subprocess.check_output(["node", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
                                     "--input-type=module", "-e", script, str(PILOT), str(args.evidence)])
    report = json.loads(score)
    if any(previous[field] != report[field] for field in ("rows", "coverage", "forecastAccuracy")):
        raise ValueError("The interval revision changed observed wealth or forecast accuracy")
    for name, strategy in report["strategies"].items():
        old_strategy = previous["strategies"][name]
        if (name != "eligible-equal-weight" and strategy != old_strategy) or any(
            strategy[field] != old_strategy[field] for field in ("intended", "observedWeight", "benchmarkGrowth")
        ):
            raise ValueError(f"The frozen portfolio changed for {name}")
    equal = report["strategies"]["eligible-equal-weight"]
    old_equal = previous["strategies"]["eligible-equal-weight"]["documentedNetGrowthBounds"]
    new_equal = equal["documentedNetGrowthBounds"]
    weight, = [order["weight"] for order in equal["intended"] if order["securityId"] == sid]
    if (new_equal["lowerNetGrowth"] != old_equal["lowerNetGrowth"] or abs(
            new_equal["upperNetGrowth"] - old_equal["upperNetGrowth"]
            - weight * (new_upper - old["bounds"]["upperNetGrowth"])) > 1e-13):
        raise ValueError("The eligible benchmark did not change by the registered position contribution")
    receipt = {"schemaVersion": 1, "decisionManifestSha256": plan["decisionManifestSha256"],
               "supplement": provenance, "coverage": report["coverage"], "securityId": sid,
               "previousCashInterval": old["bounds"], "cashInterval": bounds, "outOfHorizonSalesMilestone": str(sales_cvr),
               "unresolvedClinicalMilestoneCap": str(unsettled_cvr), "retirementPlanDateSensitivity": dates,
               "eligibleEqualWeightInterval": new_equal,
               "sourceObjects": refs, "sourceCodeSha256": {Path(__file__).name: checksum(Path(__file__).read_bytes())},
               "archives": {"evidence": archive(encoded), "score": archive(score)}}
    with args.receipt.open("x") as output:
        json.dump(receipt, output, indent=2)
        output.write("\n")


if __name__ == "__main__":
    main()
