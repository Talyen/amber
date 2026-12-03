"""Test an equal-size shortlist ordered by expected excess price gain times company size."""

import argparse
from datetime import datetime
import json
from hashlib import sha256
from pathlib import Path
import runpy
from statistics import fmean

HERE = Path(__file__).resolve().parent
RESEARCH = HERE.parent / "research" / "valuation"
REGISTER = RESEARCH / "fair-value-capital-upside-shortlist-registration.json"
FORWARD_REGISTER = RESEARCH / "fair-value-shortlist-gain-readout-registration.json"
RANKING = runpy.run_path(str(HERE / "valuation-research-shortlist-ranking.py"))
CAPPED, SIZE, CANDIDATE = "equalBlendCappedAt40Pct", "marketCapitalization", "capitalWeightedExpectedUpside"
MODELS = (CAPPED, "upsideProtected", "growthAtReasonablePrice", CANDIDATE)
METHODS = (*MODELS, SIZE)


def pinned(path, digest):
    raw = path.read_bytes()
    assert sha256(raw).hexdigest() == digest, path
    return json.loads(raw)


def prepare(panel, rate, omit_largest):
    reference = (1 + rate) ** panel["horizon"]
    groups = {}
    for formation in panel["formations"]:
        rows = formation["rows"]
        assert rows and len({row["id"] for row in rows}) == len(rows)
        assert all(row["weight"] > 0 for row in rows)
        if omit_largest:
            largest = min(rows, key=lambda row: (-row["weight"], row["id"]))
            rows = [row for row in rows if row is not largest]
        if rows:
            groups[formation["formation"]] = [
                {"issuerId": row["id"], "name": row["id"], "weight": row["weight"], "price": 1.0,
                 "observed": row["actual"], "indexRatio": formation["indexRatio"],
                 "forecasts": row["forecasts"] | {CANDIDATE: row["weight"] * max(0, row["forecasts"][CAPPED] - reference)}}
                for row in rows]
    return groups


def realized_contributions(rows, discount):
    capital = sum(row["weight"] for row in rows)
    target = rows[0]["indexRatio"] / (1 - discount)
    assert all(row["indexRatio"] == rows[0]["indexRatio"] for row in rows)
    return {row["issuerId"]: None if row["observed"] is None else
            100 * row["weight"] / capital * max(0, row["observed"] / row["price"] - target) for row in rows}


def formation_gains(rows, picks, discount):
    chosen = {method: set(ids) for method, ids in picks.items()}
    contributions = realized_contributions(rows, discount)
    assert all(ids <= contributions.keys() for ids in chosen.values())
    observed = {sid: amount for sid, amount in contributions.items() if amount is not None}
    missing = contributions.keys() - observed.keys()
    weights = {row["issuerId"]: row["weight"] for row in rows}
    capital = sum(weights.values())
    result = {
        "observedEligibleGainsPp": sum(observed.values()),
        "observedSelectedGainsPp": {method: sum(value for sid, value in observed.items() if sid in selected)
                                    for method, selected in chosen.items()},
        "unresolvedEligibleCapitalShare": sum(weights[sid] for sid in missing) / capital,
        "unresolvedSelectionCapitalShare": {method: sum(weights[sid] for sid in selected & missing) / capital
                                            for method, selected in chosen.items()},
    }
    return result, chosen, missing


def forward_preflight(reg):
    raw = FORWARD_REGISTER.read_bytes()
    rules = json.loads(raw)
    assert datetime.fromisoformat(rules["registeredAtUtc"]) < datetime.fromisoformat(reg["terminalCloseUtc"])
    for name, digest in rules["inputs"].items():
        pinned(RESEARCH / name, digest)
    return {"registrationSha256": sha256(raw).hexdigest()}


def forward_gain_readout(rows, selection, discount, reg):
    proof = forward_preflight(reg)
    if not rows:
        return proof | {"observedEligibleGainsPp": 0.0, "observedSelectedGainsPp": {},
                        "unresolvedEligibleCapitalShare": None, "unresolvedSelectionCapitalShare": {}}
    picks = selection["formations"][reg["formation"]]["pickIssuerIds"]
    gains, _, _ = formation_gains(rows, picks, discount)
    return proof | gains


def readout(groups, picks, discount):
    by_formation = {}
    missing_lower = dict.fromkeys((CAPPED, SIZE), False)
    missing_upper = dict.fromkeys((CAPPED, SIZE), False)
    for day, rows in sorted(groups.items()):
        gains, chosen, missing = formation_gains(rows, picks["formations"][day]["pickIssuerIds"], discount)
        for control in (CAPPED, SIZE):
            missing_lower[control] |= bool((chosen[control] - chosen[CANDIDATE]) & missing)
            missing_upper[control] |= bool((chosen[CANDIDATE] - chosen[control]) & missing)
        by_formation[day] = gains | {
            "candidatePicksAtCappedDiscountThreshold": len(chosen[CANDIDATE] & chosen[CAPPED]),
        }
    details = list(by_formation.values())
    gains = {method: fmean(row["observedSelectedGainsPp"][method] for row in details) for method in METHODS}
    total = fmean(row["observedEligibleGainsPp"] for row in details)
    summaries = {}
    for method in METHODS:
        tally = picks["methods"][method]
        summaries[method] = {"verifiedWinners": tally["hits"], "unresolvedPicks": tally["unresolved"],
                             "winnerCapitalRecall": tally["matchedCapitalRecall"], "observedSelectedGainsPp": gains[method],
                             "shareOfObservedEligibleGains": gains[method] / total if total else None}
    differences = {}
    for control in (CAPPED, SIZE):
        advantage = gains[CANDIDATE] - gains[control]
        differences[control] = {"observedGainAdvantagePp": advantage,
                                "gainAdvantageBoundsPp": [None if missing_lower[control] else advantage,
                                                          None if missing_upper[control] else advantage]}
    return {"observations": picks["observations"], "verifiedOutcomes": picks["verifiedOutcomes"],
            "totalMajorWinners": picks["observedWinners"], "picksPerMethod": picks["picksPerMethod"],
            "candidatePicksAtCappedDiscountThreshold": sum(row["candidatePicksAtCappedDiscountThreshold"] for row in details),
            "observedEligibleGainsPp": total, "methods": summaries, "candidateGainDifference": differences,
            "byFormation": by_formation}


def panel_report(panel, benchmark, rank, omit_largest):
    rate, discount = benchmark["benchmarkRates"][0], benchmark["minimumDiscount"]
    assert rank["referenceMethod"] == CAPPED and rank["sizeControl"] == SIZE
    groups = prepare(panel, rate, omit_largest)
    picks = RANKING["compare"](groups, MODELS, panel["horizon"], rate, discount, rank, include_issuer_picks=True)
    return readout(groups, picks, discount)


def evaluate(pack):
    raw = REGISTER.read_bytes()
    rules = json.loads(raw)
    inputs = {name: pinned(RESEARCH / name, digest) for name, digest in rules["inputs"].items()}
    sweep = inputs["fair-value-company-sweep-receipt.json"]
    digest = sweep["objects"]["panels.json"]
    sample = pinned(pack, digest)
    assert sample["registrationSha256"] == sweep["registrationSha256"]
    benchmark = inputs["fair-value-undervaluation-registration.json"]
    rank = inputs["fair-value-shortlist-ranking-registration.json"]
    results = {name: {"horizon": panel["horizon"],
                      "allEligible": panel_report(panel, benchmark, rank, False),
                      "withoutLargestEachFormation": panel_report(panel, benchmark, rank, True)}
               for name, panel in sample["panels"].items()}
    primary = results["modernFiveYear"]
    full, reduced = primary["allEligible"], primary["withoutLargestEachFormation"]
    conditions = {}
    for control in (CAPPED, SIZE):
        difference = full["candidateGainDifference"][control]
        least = difference["gainAdvantageBoundsPp"][0]
        conditions[control] = {
            "atLeastAsManyWinners": full["methods"][CANDIDATE]["verifiedWinners"] >= full["methods"][control]["verifiedWinners"],
            "largerObservedGains": difference["observedGainAdvantagePp"] > 0,
            "largerGainsWithoutLargest": reduced["candidateGainDifference"][control]["observedGainAdvantagePp"] > 0,
            "largerGainsAcrossMissingOutcomes": least is not None and least > 0,
        }
    return {"registrationSha256": sha256(raw).hexdigest(), "sourcePanelSha256": digest, "scope": "Development evidence",
            "advanceSelectionCandidate": all(all(checks.values()) for checks in conditions.values()),
            "primaryChecks": conditions, "panels": results}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("development_panels", type=Path)
    args = parser.parse_args()
    print(json.dumps(evaluate(args.development_panels), indent=2, sort_keys=True, allow_nan=False))
