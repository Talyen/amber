"""Compare public Databento samples with the frozen June 2020 development pilot."""

import argparse
import ast
import csv
import gzip
import hashlib
import io
import json
from collections import Counter
from datetime import datetime
from decimal import Decimal
from pathlib import Path


PILOT = Path("research/valuation/pilots/spy-2020q2")
OBJECTS = Path(".valuation-backtest/snapshots/objects")
ACTIONS_URL = "https://sample-pcaps-dl.databento.com/reference/databento-corporate-actions-us-20200825.csv"
SECURITY_MASTER_URL = "https://sample-pcaps-dl.databento.com/reference/databento-secmaster-us-2021-06.csv"


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def checked(path, expected):
    data = path.read_bytes()
    if sha256(data) != expected:
        raise ValueError(f"Source digest differs for {path}")
    return data


def samples(path, digest):
    data = checked(path, digest)
    return list(csv.DictReader(io.StringIO(data.decode("utf-8-sig"), newline="")))


def compare(actions_path, securities_path):
    action_hash = "2b666d8b89739fc3edb50db92adf80961b4074f25189faaf4d5949bec9a03e82"
    security_hash = "5a31c3420d270d7956d2c928b2231fd5b1249b14680f1ae45092a40206d16450"
    actions = samples(actions_path, action_hash)
    securities = samples(securities_path, security_hash)
    roster_bytes = (PILOT / "roster.json").read_bytes()
    roster = json.loads(roster_bytes)
    by_isin = {row["isin"]: row["securityId"] for row in roster["rows"] if row["isin"]}
    by_cusip = {row["cusip"]: row["securityId"] for row in roster["rows"] if row["cusip"]}
    case_bytes = (PILOT / "market-source-registration.json").read_bytes()
    cases = json.loads(case_bytes)["cases"]
    receipt_bytes = (PILOT / "alphabet-classes-wealth-receipt.json").read_bytes()
    receipt = json.loads(receipt_bytes)
    decision_dir = PILOT / "decision-v2"
    decision_sha = receipt["decisionManifestSha256"]
    decision_manifest = json.loads(checked(decision_dir / "manifest.json", decision_sha))
    decisions = {
        row["securityId"]: row for row in map(json.loads, checked(
            decision_dir / "decisions.jsonl", decision_manifest["artifacts"]["decisions.jsonl"]
        ).splitlines())
    }
    source = receipt["archives"]["evidence"]
    raw = gzip.decompress(checked(OBJECTS / source["objectSha256"], source["objectSha256"]))
    outcomes = json.loads(raw)
    if (sha256(raw) != source["rawSha256"] or outcomes["decisionManifestSha256"] != decision_sha
            or len(roster["rows"]) != roster["originalHoldings"] or len(decisions) != roster["originalHoldings"]
            or {row["securityId"] for row in roster["rows"]} != decisions.keys()):
        raise ValueError("Market source comparison requires the same frozen roster and payoff ledger.")
    payoffs = {row["securityId"]: row.get("fromExecution") or {} for row in outcomes["rows"]}

    def match(rows):
        matched = []
        for row in rows:
            isin = by_isin.get(row["isin"])
            cusip = by_cusip.get(row["us_code"])
            if isin and cusip and isin != cusip:
                raise ValueError("Provider identifiers resolve to different frozen security classes.")
            if isin or cusip:
                matched.append((isin or cusip, row))
        return matched

    action_matches = match(actions)
    security_matches = match(securities)
    decision_close = datetime.fromisoformat(decision_manifest["decisionAt"].replace("Z", "+00:00"))
    identity_details = [{
        "securityId": key,
        "issuerMatches": bool(row["cik"]) and row["cik"].zfill(10) == decisions[key]["issuerId"],
        "effectiveAt": row["ts_effective"],
        "recordedAt": row["ts_record"],
        "availableAtDecision": datetime.fromisoformat(row["ts_effective"]) <= decision_close
        and datetime.fromisoformat(row["ts_record"]) <= decision_close,
    } for key, row in security_matches]

    dividends = []
    for key, row in action_matches:
        if row["event"] != "DIV" or row["rate_currency"] != "USD" or row["default_option_flag"] != "True":
            continue
        amount = Decimal(str(ast.literal_eval(row["rate_info"])["gross_dividend"])).quantize(Decimal("0.000001"))
        recorded = [event for event in payoffs[key].get("actions", []) if event["type"] == "dividend"
                    and event["securityId"] == key and event["session"] == row["ex_date"]]
        dividends.append({
            "securityId": key, "tickerAtFormation": decisions[key]["ticker"], "exDate": row["ex_date"],
            "providerPaymentDate": row["payment_date"], "usdPerShare": float(amount),
            "matchesFrozenNominalAmount": len(recorded) == 1 and Decimal(str(recorded[0]["amount"])) == amount,
        })
    linked = {key for key, _ in action_matches + security_matches}
    return {
        "schemaVersion": 1, "mode": "public-reference-sample-screen", "provider": "Databento",
        "decisionManifestSha256": decision_sha, "rosterSha256": sha256(roster_bytes),
        "marketQualificationSha256": sha256(case_bytes), "pilotOutcomeReceiptSha256": sha256(receipt_bytes),
        "sourceCodeSha256": sha256(Path(__file__).read_bytes()), "frozenHoldings": roster["originalHoldings"],
        "corporateActions": {
            "url": ACTIONS_URL, "sha256": action_hash, "rows": len(actions),
            "eventDates": sorted({row["event_date"] for row in actions}),
            "matchedRosterClasses": len({key for key, _ in action_matches}),
            "matchedEvents": dict(sorted(Counter(row["event"] for _, row in action_matches).items())),
            "crossCheckedUsdDividends": dividends,
        },
        "securityMaster": {
            "url": SECURITY_MASTER_URL, "sha256": security_hash, "rows": len(securities),
            "matchedRosterClasses": len({key for key, _ in security_matches}), "records": identity_details,
        },
        "registeredCaseMetadataCoverage": [{
            "case": case["key"], "matchedClasses": len(set(case["securityIds"]) & linked),
            "registeredClasses": len(case["securityIds"]),
        } for case in cases],
        "qualifiedForHistoricalExpansion": False,
        "remainingEvidence": [
            "Complete licensed source extracts spanning both registered closes and the full holding period",
            "Point-in-time class mappings and official raw closing prices",
            "All registered merger, spin-off, cancellation and beneficial cash-credit cases",
            "Matched benchmark levels, supported recovery bounds and recorded usage rights",
        ],
    }


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("actions", type=Path)
    cli.add_argument("security_master", type=Path)
    args = cli.parse_args()
    print(json.dumps(compare(args.actions, args.security_master), indent=2))
