"""Replay the KRE filing follow-up with additional source-backed accounting scope."""

import argparse
from collections import Counter
from functools import partial
import importlib.util
import json
from pathlib import Path


def load(name):
    path = Path(__file__).with_name(name + ".py")
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


FOLLOWUP = load("valuation-research-bank-common-equity-followup")
RULES = load("read-valuation-bank-filing-scope")
SOURCE = FOLLOWUP.SOURCE
PRIOR = "bank-common-equity-followup-receipt"


def rows(receipt):
    return {(group["decisionAt"], *SOURCE.key(case)): case
            for group in json.loads(SOURCE.archived(receipt["detail"])) for case in group["cases"]}


def verify_additions(before, after):
    previous, current = rows(before), rows(after)
    if previous.keys() != current.keys():
        raise ValueError("The frozen common-book follow-up roster changed")
    additions = []
    methods = Counter()
    for identity, new in current.items():
        old = previous[identity]
        if any(old[field] != new[field] for field in ("ticker", "cik", "key", "relationship")):
            raise ValueError(f"The frozen security relationship changed for {identity}")
        changed = []
        for side in FOLLOWUP.SIDES:
            past, observed = old[side], new[side]
            if any(past[field] != observed[field] for field in (
                    "filing", "commonBook", "fiscalShares", "companyFactsSha256", "instantTaggedDollars")):
                raise ValueError(f"Frozen filing inputs changed for {identity} {side}")
            if past["tangible"]["status"] == "reconciled" and past["tangible"] != observed["tangible"]:
                raise ValueError(f"Previously reconciled tangible equity changed for {identity} {side}")
            if (past["earnings"]["trailingCommonEarnings"] is not None and
                    past["earnings"]["trailingCommonEarnings"] != observed["earnings"]["trailingCommonEarnings"]):
                raise ValueError(f"Previously reconciled earnings changed for {identity} {side}")
            if past["tangible"]["status"] != "reconciled" and observed["tangible"]["status"] == "reconciled":
                method = observed["tangible"]["proof"]["method"]
                methods[method] += 1
                changed.append({"side": side, "method": method})
            if (past["earnings"]["trailingCommonEarnings"] is None and
                    observed["earnings"]["trailingCommonEarnings"] is not None):
                method = "filed-basic-eps-formula-and-exact-dated-table"
                methods[method] += 1
                changed.append({"side": side, "method": method})
        if new["additionalMatchedHistory"] and not old["additionalMatchedHistory"]:
            additions.append({"decisionAt": identity[0], "cik": identity[1], "key": identity[2], "ticker": new["ticker"],
                              "matchedEndpointsReconciledOnThisPass": changed})
    return additions, dict(sorted(methods.items()))


def replay():
    prior, hash_of_prior = SOURCE.receipt(PRIOR)
    registered = json.loads(SOURCE.archived(prior["documents"]))
    report = FOLLOWUP.run(Path(".valuation-backtest/bank-roster/common-equity-sources"), registered,
                          tangible_fallback=partial(RULES.tangible_fallback, FOLLOWUP),
                          earnings_fallback=partial(RULES.earnings_proof, SOURCE, FOLLOWUP.SUPPLEMENT))
    if report["dependencySha256"] != prior["dependencySha256"] or report["documents"] != prior["documents"]:
        raise ValueError("The source bodies or frozen research dependencies changed")
    additions, methods = verify_additions(prior, report)
    previous = prior["issuerCoverageWithEarningsAndTangibleBook"]
    current = report["issuerCoverageWithEarningsAndTangibleBook"]
    if previous["matchedHistories"] + len(additions) != current["matchedHistories"]:
        raise ValueError("The matched histories do not reconcile to the frozen follow-up")
    return {**report, "mode": "common-equity-followup-filing-scope-recovery",
            "underlyingFollowupSha256": hash_of_prior, "matchesBeforeFilingScopeRecovery": previous,
            "additionalHistoriesOnThisPass": len(additions), "resolvedEndpointsByMethod": methods,
            "newMatchedHistories": additions}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=Path("research/valuation/bank-filing-scope-recovery-receipt.json"))
    args = parser.parse_args()
    result = replay()
    args.output.write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps({key: result[key] for key in (
        "matchesBeforeFilingScopeRecovery", "issuerCoverageWithEarningsAndTangibleBook",
        "additionalHistoriesOnThisPass", "resolvedEndpointsByMethod")}, indent=2))
