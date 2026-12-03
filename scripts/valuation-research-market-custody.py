"""Count known research exposure at the original weights of all eight market cohorts."""

import argparse
from collections import defaultdict
import gzip
from hashlib import sha256
import json
from pathlib import Path
import re


RESEARCH = Path(__file__).resolve().parents[1] / "research/valuation"
PILOT = "spy-2020q2"
PILOT_FILES = RESEARCH / "pilots" / PILOT


def digest(raw):
    return sha256(raw).hexdigest()


def pinned(path, expected):
    raw = path.read_bytes()
    if digest(raw) != expected:
        raise ValueError(f"Archived evidence changed: {path}")
    return raw


def object_bytes(archive, expected):
    if not re.fullmatch(r"[a-f0-9]{64}", expected):
        raise ValueError("An archived object requires a SHA-256 digest.")
    return pinned(archive / "snapshots/objects" / expected, expected)


def overlaps(first, last, a, b):
    return first <= b and a <= last


def frozen_decisions(archive, cohort):
    expected = cohort["decisionRowsSha256"]
    raw = (pinned(PILOT_FILES / "decision-v2/decisions.jsonl", expected) if cohort["id"] == PILOT
           else object_bytes(archive, expected))
    rows = [json.loads(line) for line in raw.splitlines()]
    decisions = {row["securityId"]: row["issuerId"] for row in rows}
    if len(decisions) != len(rows) or len(decisions) != cohort["originalHoldings"]:
        raise ValueError(f"Decisions do not cover the whole frozen roster: {cohort['id']}.")
    return decisions


def read_index(archive, history):
    reference = json.loads(pinned(RESEARCH / "issuer-period-receipt.json", history["issuerPeriodEvidence"]["sha256"]))
    index = reference["fullIndex"]
    panel_bytes = gzip.decompress(object_bytes(archive, index["sha256"]))
    if digest(panel_bytes) != index["uncompressedSha256"]:
        raise ValueError("The issuer-period exposure payload changed.")
    panels = json.loads(panel_bytes)["panels"]
    if len(panels) != index["panels"] or sum(len(panel["rows"]) for panel in panels) != index["rowsIncludingPanelRevisions"]:
        raise ValueError("The issuer-period evidence count changed.")
    blocked = {row["digest"] for row in history["reservations"].values() if row["status"] != "spent"}
    if any(panel["status"]["sha256"] in blocked for panel in panels):
        raise ValueError("The exposure index contains a protected panel.")
    records = defaultdict(list)
    for panel in panels:
        for row in panel["rows"]:
            if row["issuer"] is not None:
                records[row["issuer"]].append(row)
    return records, index


def pilot_exposure(archive, pilot):
    reference_raw = (PILOT_FILES / "alphabet-classes-wealth-receipt.json").read_bytes()
    reference = json.loads(reference_raw)
    if reference["decisionManifestSha256"] != pilot["formationFreezeSha256"]:
        raise ValueError("The pilot receipt belongs to a different freeze.")
    asset = reference["archives"]["score"]
    compressed = object_bytes(archive, asset["objectSha256"])
    raw = gzip.decompress(compressed)
    if digest(raw) != asset["rawSha256"] or len(compressed) != asset["bytes"]:
        raise ValueError("The archived pilot score digest changed.")
    source = json.loads(raw)
    if (source["decisionManifestSha256"] != pilot["formationFreezeSha256"] or
            source["outcomeSha256"] != reference["archives"]["evidence"]["rawSha256"] or
            len(source["rows"]) != pilot["originalHoldings"]):
        raise ValueError("The pilot score lost its original formation, outcomes or roster.")
    decisions = frozen_decisions(archive, pilot)
    by_id = {row["securityId"]: row["fromExecution"]["status"] for row in source["rows"]}
    if by_id.keys() != decisions.keys():
        raise ValueError("The pilot dispositions do not match the frozen holding keys.")
    observed = {decisions[key] for key, status in by_id.items() if status == "observed" and decisions[key] is not None}
    if sum(status == "observed" for status in by_id.values()) != reference["coverage"]["observedExecutionWealth"]:
        raise ValueError("The pilot observed-path count changed.")
    return observed, digest(reference_raw)


def flags(rows, first, last):
    labels = [label for row in rows for label in row["labels"]]
    return {
        "recordedIssuer": bool(rows),
        "sameFormationIssuer": any(row["formation"] == first for row in rows),
        "overlappingShareholderWealth": any(label["target"] == "shareholder-wealth" and
                                            overlaps(first, last, label["from"], label["through"]) for label in labels),
        "overlappingReportedFundamentals": any(label["target"] == "reported-fundamentals" and
                                               overlaps(first, last, label["from"], label["through"]) for label in labels),
    }


def weight_summary(holdings):
    if len({row["securityId"] for row in holdings}) != len(holdings) or any(row["weight"] <= 0 for row in holdings):
        raise ValueError("A frozen portfolio contains duplicate positions or nonpositive weights.")
    if holdings and abs(sum(row["weight"] for row in holdings) - 1) > 1e-9:
        raise ValueError("A frozen portfolio must preserve its original intended weight.")
    return {"positions": len(holdings), "distinctIssuers": len({row["issuerId"] for row in holdings}),
            "buckets": {flag: {"positions": sum(row["flags"][flag] for row in holdings),
                               "weightPct": round(100 * sum(row["weight"] for row in holdings if row["flags"][flag]), 6)}
                        for flag in holdings[0]["flags"]} if holdings else {}}


def reservation_evidence(archive, history):
    artifacts = history["artifacts"]
    source = object_bytes(archive, artifacts["original-shareholder-reservations.json"])
    midcap = json.loads(source)["midcap"]
    eligible = json.loads(object_bytes(archive, artifacts[history["reservations"]["midcap"]["eligibility"]]))
    earlier = json.loads(object_bytes(archive, artifacts["independent-issuers-2010-2012.json"]))["validation"]
    claim = history["reservations"]["earlier-large-cap"]
    if (history["reservations"]["midcap"]["status"] != "sealed" or claim["status"] != "claimed-unresolved" or
            midcap["sha256"] != history["reservations"]["midcap"]["digest"] or
            midcap["formationDates"] != history["reservations"]["midcap"]["formationDates"] or
            midcap["observations"] != eligible["originalRows"] or eligible["outcomesInspectedOrScored"] or
            any(earlier[key] != claim[key] for key in ("from", "through")) or
            earlier["digest"] == claim["digest"] or history["consumedOutcomePanels"].get(earlier["digest"]) !=
            "independent-issuers-2010-2012.json"):
        raise ValueError("The archived reservation metadata disagrees with the research history.")
    return {"midcap": {"recordedRows": midcap["observations"], "recordedIssuers": midcap["issuers"],
                       "eligibilityReceiptSha256": artifacts[history["reservations"]["midcap"]["eligibility"]],
                       "maximumOperatingRowsWithFiveFullFiscalYears":
                           eligible["maximumOperatingRowsWithFiveFullFiscalYearsFromAvailableAuditedHistories"],
                       "issuerEvidence": "outcome-blind-reservation-roster-missing"},
            "earlier-large-cap": {"claimDigest": claim["digest"], "separateCompletedValidationDigest": earlier["digest"],
                                 "issuerEvidence": "claim-specific-inventory-and-receipt-missing"}}


def audit(archive):
    history_raw = (RESEARCH / "history.json").read_bytes()
    history = json.loads(history_raw)
    weights_raw = (RESEARCH / "market-expansion-portfolio-receipt.json").read_bytes()
    weights = json.loads(weights_raw)
    scope = json.loads(pinned(RESEARCH / "market-expansion-scope-receipt.json", weights["marketScopeSha256"]))
    if scope["historyManifestSha256"] != digest(history_raw):
        raise ValueError("Portfolio formation uses a different research history.")
    records, exposure_index = read_index(archive, history)
    pilot = next(row for row in scope["formations"] if row["id"] == PILOT)
    pilot_issuers, pilot_digest = pilot_exposure(archive, pilot)
    clock_by_cohort = {row["id"]: row for row in scope["formations"]}
    formations = []
    for cohort in weights["formations"]:
        name = cohort["id"]
        clock = clock_by_cohort.pop(name)
        same = ("decisionAt", "scheduledEntryAt", "forecastExitAt", "portfolioExitAt",
                "decisionRowsSha256", "formationFreezeSha256")
        if any(clock[key] != cohort[key] for key in same):
            raise ValueError(f"Portfolio dates or decisions changed for {name}.")
        first = clock["decisionAt"][:10]
        last = max(clock["forecastExitAt"], clock["portfolioExitAt"])[:10]
        pilot_period_overlaps = overlaps(first, last, pilot["decisionAt"][:10], pilot["portfolioExitAt"][:10])
        decisions = frozen_decisions(archive, cohort)
        portfolio_sha = cohort["intendedWeightsSha256"]
        raw = (pinned(PILOT_FILES / "decision-v2/portfolios.json", portfolio_sha) if name == PILOT
               else object_bytes(archive, portfolio_sha))
        strategies = {"eligible-equal-weight": None, "incumbent-fair-value-gap": None,
                      "incumbent-shareholder-return": None, "normalized-cash-yield": None}
        for key, portfolio in json.loads(raw).items():
            holdings = []
            for position in portfolio["intended"]:
                cik = decisions[position["securityId"]]
                if cik is None or not re.fullmatch(r"\d{10}", cik):
                    raise ValueError(f"An intended position lacks a frozen issuer ID: {name}.")
                known = flags(records.get(cik, []), first, last)
                pilot_observed = pilot_period_overlaps and cik in pilot_issuers
                holdings.append({**position, "issuerId": cik, "flags": {**known,
                    "overlappingPilotObservedWealth": pilot_observed,
                    "overlappingRecordedWealthIncludingPilot": known["overlappingShareholderWealth"] or pilot_observed}})
            strategies[key] = weight_summary(holdings)
        if set(strategies) != set(cohort["strategies"]) or any(row is None for row in strategies.values()):
            raise ValueError(f"Frozen portfolio strategies changed for {name}.")
        reservations = {label: {"status": requirement["status"], "digest": requirement["digest"],
                                "from": requirement["from"], "through": requirement["through"]}
                        for label, requirement in history["reservations"].items()
                        if requirement["status"] != "spent" and overlaps(first, last, requirement["from"], requirement["through"])}
        formations.append({"id": name, "from": first, "through": last, "unresolvedProtection": reservations,
                           "intendedWeightsSha256": portfolio_sha, "strategyExposure": strategies})
    if clock_by_cohort:
        raise ValueError("A scoped market formation is missing from the archived portfolios.")
    return {"schemaVersion": 1, "mode": "issuer-period-exposure-at-frozen-portfolio-weights",
            "historySha256": digest(history_raw), "marketPortfolioReceiptSha256": digest(weights_raw),
            "issuerPeriodIndexSha256": exposure_index["sha256"], "indexedSourcePanels": exposure_index["panels"],
            "pilotReceiptSha256": pilot_digest, "pilotObservedWealthIssuers": len(pilot_issuers),
            "protectedReservationEvidence": reservation_evidence(archive, history), "formations": formations}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("private_archive", type=Path)
    args = parser.parse_args()
    print(json.dumps(audit(args.private_archive), indent=2))
