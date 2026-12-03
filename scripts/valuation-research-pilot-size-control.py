"""Compare frozen pilot portfolios with position-weighted market-size benchmarks."""

import argparse
from collections import Counter
from datetime import datetime
from itertools import combinations, product
from math import isclose, isfinite
from pathlib import Path
import json
import runpy


DELIVERY = runpy.run_path(str(Path(__file__).with_name("valuation-research-market-delivery.py")))
PILOT = DELIVERY["PILOT"]
checked, checksum = DELIVERY["checked"], DELIVERY["checksum"]


def size_at_formation(decision, source, close, policy):
    annuals = source.get("annuals") or []
    latest = source.get("latest")
    if not annuals or not latest or annuals[-1].get("periodEndDate") != latest["periodEnd"]:
        return None
    quote = source.get("quote")
    shares = annuals[-1]["evidence"].get("commonShares", [])
    if not quote or len(shares) != 1:
        return None
    share = shares[0]
    if (quote["ticker"] != decision["ticker"] or quote["price"] != decision["decisionPrice"]
            or latest["cik"] != decision["issuerId"] or share["unit"] != "shares" or share["quarters"] != 0):
        raise ValueError(f"The sizing evidence belongs to a different price or security: {decision['securityId']}.")
    availability = datetime.fromisoformat(share["filedAt"].replace("Z", "+00:00"))
    if availability.tzinfo is None:
        available = availability.date() < close.date()
    else:
        available = availability <= close
    cap = quote["price"] * share["value"] / 1_000_000
    if not available or not isfinite(cap) or cap <= 0:
        raise ValueError(f"Invalid or late common-share evidence: {decision['securityId']}.")
    if cap >= policy["largeMinimumMarketCapUsdMillions"]:
        return "large"
    return "mid" if cap >= policy["midMinimumMarketCapUsdMillions"] else "small"


def paired_size_spreads(orders, classifications, comparisons, growth, annualized):
    def anchored(weights):
        return sum(weight * growth.get(classifications[security], 0) for security, weight in weights.items())

    results = []
    for (name_a, a), (name_b, b) in combinations(orders.items(), 2):
        unclassified = sorted(security for security in a.keys() | b.keys() if classifications[security] == "unclassified")
        known_a, known_b = anchored(a), anchored(b)
        weights_a = [a.get(security, 0) for security in unclassified]
        weights_b = [b.get(security, 0) for security in unclassified]
        low, high = float("inf"), float("-inf")
        for assignments in product(growth.values(), repeat=len(unclassified)):
            benchmark_a = known_a + sum(weight * value for weight, value in zip(weights_a, assignments))
            benchmark_b = known_b + sum(weight * value for weight, value in zip(weights_b, assignments))
            difference = annualized(benchmark_a) - annualized(benchmark_b)
            low, high = min(low, difference), max(high, difference)
        net_a = comparisons[name_a]["frozenAnnualizedNetReturnPct"]
        net_b = comparisons[name_b]["frozenAnnualizedNetReturnPct"]
        results.append({"ranking": name_a, "reference": name_b, "unclassifiedSecurities": len(unclassified),
            "sharedUnclassifiedSecurities": sum(x > 0 and y > 0 for x, y in zip(weights_a, weights_b)),
            "matchedBenchmarkSpreadPctPoints": {"lower": low, "upper": high},
            "sizeAdjustedRankingSpreadPctPoints": {"lower": net_a["lower"] - net_b["upper"] - high,
                "upper": net_a["upper"] - net_b["lower"] - low}})
    return results


def audit(evidence_file, levels_file):
    decision_digest, _, payoff_digest, decisions, _, outcomes, materiality = DELIVERY["reference_inputs"]()
    manifest = json.loads(checked(PILOT / "decision-v2/manifest.json", decision_digest))
    evidence = [json.loads(line) for line in checked(evidence_file, manifest["evidenceSha256"]).splitlines()]
    evidence_by_security = {row["securityId"]: row for row in evidence}
    if len(evidence_by_security) != len(evidence) or not evidence_by_security.keys() <= decisions.keys():
        raise ValueError("The original evidence contains duplicated or foreign securities.")
    benchmark_bytes = (PILOT / "benchmark-source-audit.json").read_bytes()
    benchmark = json.loads(benchmark_bytes)
    tracks = json.loads(checked(levels_file, benchmark["benchmarkLevelsSha256"]))
    prospective = checked(PILOT.parents[1] / "prospective-registration.json", benchmark["prospectiveRegistrationSha256"])
    size_policy = json.loads(prospective)["formation"]["executionPolicy"]
    benchmark_ids = set(size_policy["sizeBenchmarks"].values())
    if benchmark["pilotRegistrationSha256"] != manifest["registrationSha256"] or {track["id"] for track in tracks} != benchmark_ids:
        raise ValueError("The benchmark tracks belong to a different pilot or size policy.")
    run = DELIVERY["score"](outcomes)
    original_ranking_bytes = (PILOT / "alphabet-classes-ranking-receipt.json").read_bytes()
    original_ranking = json.loads(original_ranking_bytes)
    if (original_ranking["boundsReceiptSha256"] != payoff_digest
            or original_ranking["decisionManifestSha256"] != decision_digest):
        raise ValueError("The archived ranking receipt belongs to a different freeze or payoff record.")
    entry, exit_session = (run[field][:10] for field in ("scheduledEntryAt", "portfolioExitAt"))
    first, last = (datetime.fromisoformat(run[field].replace("Z", "+00:00")) for field in ("scheduledEntryAt", "portfolioExitAt"))
    years = (last - first).total_seconds() / (365.2425 * 86400)
    decision_close = datetime.fromisoformat(run["decisionAt"].replace("Z", "+00:00"))

    def annualized(value):
        return 100 * (value ** (1 / years) - 1)

    growth = {}
    for track in tracks:
        levels = {quote["session"]: quote["close"] for quote in track["levels"]}
        if track["id"] in growth or len(levels) != len(track["levels"]) or track["convention"] != "total-return-index":
            raise ValueError(f"Invalid total-return benchmark: {track['id']}.")
        growth[track["id"]] = levels[exit_session] / levels[entry]
    for row in benchmark["benchmarks"]:
        replay = next(outcome for outcome in row["horizons"] if outcome["years"] == 5)
        if replay["executionExit"] != exit_session or not isclose(growth[row["id"]], replay["executionGrowth"], abs_tol=1e-12):
            raise ValueError("The benchmark report and daily tracks disagree.")

    comparisons = {}
    classifications = {}
    orders = {}
    for name, strategy in run["strategies"].items():
        weights = Counter()
        counts = Counter()
        for position in strategy["intended"]:
            security = position["securityId"]
            size = size_at_formation(decisions[security], evidence_by_security.get(security, {}), decision_close, size_policy)
            symbol = size_policy["sizeBenchmarks"][size] if size else "unclassified"
            classifications[security] = symbol
            weights[symbol] += position["weight"]
            counts[symbol] += 1
        if not isclose(sum(weights.values()), 1, abs_tol=1e-12):
            raise ValueError(f"Frozen intended weights do not sum to one: {name}.")
        known = sum(weights[symbol] * price for symbol, price in growth.items())
        unresolved = weights["unclassified"]
        index_low = annualized(known + unresolved * min(growth.values()))
        index_high = annualized(known + unresolved * max(growth.values()))
        terminal = strategy["documentedNetGrowthBounds"]
        if terminal is None:
            raise ValueError(f"This sensitivity requires documented bounds for every intended holding in {name}.")
        net_low, net_high = (annualized(terminal[key]) for key in ("lowerNetGrowth", "upperNetGrowth"))
        original_terminal = original_ranking["strategies"][name]["frozen"]["terminal"]
        if not all(isclose(terminal[f"{side}NetGrowth"], original_terminal[side], abs_tol=1e-12)
                   for side in ("lower", "upper")):
            raise ValueError(f"Frozen portfolio wealth changed for {name}.")
        broad = annualized(growth[size_policy["broadBenchmark"]])
        comparisons[name] = {"intendedPositions": dict(counts), "intendedWeight": dict(weights),
            "frozenAnnualizedNetReturnPct": {"lower": net_low, "upper": net_high},
            "matchedBenchmarkAnnualizedGrossReturnPct": {"lower": index_low, "upper": index_high},
            "netMinusMatchedBenchmarkPctPoints": {"lower": net_low - index_high, "upper": net_high - index_low},
            "netMinusBroadBenchmarkPctPoints": {"lower": net_low - broad, "upper": net_high - broad}}
        if name != "eligible-equal-weight":
            orders[name] = {position["securityId"]: position["weight"] for position in strategy["intended"]}

    return {"schemaVersion": 1, "mode": "descriptive size-benchmark sensitivity on frozen June 2020 outcomes",
        "sourceHashes": {"decision": decision_digest, "formationEvidence": manifest["evidenceSha256"],
            "outcomeReceipt": payoff_digest, "originalRanking": checksum(original_ranking_bytes),
            "benchmarkAudit": checksum(benchmark_bytes),
            "benchmarkLevels": benchmark["benchmarkLevelsSha256"], "scoredOutcomes": run["outcomeSha256"],
            "runner": checksum(Path(__file__).read_bytes())},
        "entry": entry, "exit": exit_session, "years": years, "materialityPctPoints": materiality,
        "benchmarkGrowth": growth, "comparisons": comparisons,
        "pairedSizeAdjustedComparisons": paired_size_spreads(orders, classifications, comparisons, growth, annualized)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("formation_evidence", type=Path)
    parser.add_argument("benchmark_levels", type=Path)
    options = parser.parse_args()
    print(json.dumps(audit(options.formation_evidence, options.benchmark_levels), indent=2))
